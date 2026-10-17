/**
 * Epicurrents EDF exporter. Produces a de-identified EDF file plus a metadata sidecar from a decoded biosignal
 * resource, allowing any importable format to be converted into de-identified EDF.
 * @package    epicurrents/edf-reader
 * @copyright  2023 Sampsa Lohi
 * @license    Apache-2.0
 */

import { GenericStudyExporter } from '@epicurrents/core'
import type {
    AnnotationEventTemplate,
    AnnotationLabelTemplate,
    BiosignalAnnotationEvent,
    BiosignalHeaderRecord,
    BiosignalMontage,
    BiosignalResource,
    DerivedChannelProperties,
    FileFormatExporter,
    MediaDataset,
    SignalExportChannel,
    SignalExportSelection,
    SignalExportSourceChannel,
} from '@epicurrents/core/types'
import {
    applyExportSelection,
    DOWNSAMPLE_CUTOFF_FRACTION,
    getSignalScale,
} from '@epicurrents/core/util'
import EdfEncoder from './EdfEncoder'
import { encodePayload, type EdfEncodePayload } from './encodePayload'
import { extractSignalModality } from '#util'
import type { EdfRecordingType } from '#types'
import { Log } from 'scoped-event-log'

const SCOPE = 'EdfExporter'
/** The montage layer's marker for a channel that maps to no source signal. */
const NOT_MAPPED = -1

/**
 * Options controlling an EDF export.
 */
export type EdfExportOptions = {
    /**
     * De-identify the EDF file: blank the header's subject fields and keep only the structure and codes of events and
     * labels, dropping every typed field (label, text, value, matching name) and the author. Default true.
     */
    deidentify?: boolean
    /** De-identify the metadata sidecar as well. Defaults to false, so the sidecar preserves the original metadata. */
    deidentifySidecar?: boolean
    /**
     * Dither the samples as they are quantized: noise of under one digital step, from a cryptographic source, before
     * rounding. The same recording exported twice then never gives the same bytes, so an export cannot be found by
     * re-encoding a copy of the original and comparing bytes or hashes. It does not stop correlating the signal with
     * the original, since the noise stays under one quantization step and leaves the signal's shape unchanged.
     * Defaults to false.
     */
    dither?: boolean
    /**
     * Embed the sidecar as a footer inside the EDF file, marked in the header's reserved field, so the recording
     * travels as one file. This is the container the platform ingests: it detaches the footer and stores the EDF
     * alone, and the footer's events, with the codes they carry, and interruptions become its rows. The footer is
     * de-identified whenever the file is, or when `deidentifySidecar` is set; the sidecar is still returned separately.
     * Defaults to false.
     */
    embedFooter?: boolean
    /**
     * Keys to leave out of the sidecar and the embedded footer wherever they occur, at any depth: the metadata a
     * destination refuses, which a target states as `SignalExportConstraints.forbiddenMetadataKeys`. Removal follows
     * de-identification, so a key it only blanks, such as `subject`, is gone entirely.
     */
    removeMetadataKeys?: string[]
    /**
     * Reduce the recording before encoding it: a range, an ordered set of channels under output labels, one output
     * rate and an amplitude range, applied with core's `applyExportSelection`. Amplitude ranges are in each channel's
     * unit and become the channels' physical range in the header. Events and interruptions are clipped to the range
     * and re-based to its start, and an event keeps only the channels the selection keeps. The whole recording when
     * omitted. The output rate must be a whole number of hertz, since the file is written in one-second records.
     */
    selection?: SignalExportSelection
}

/**
 * Result of an EDF export.
 */
export type EdfExportResult = {
    /** The encoded EDF file bytes. */
    edf: ArrayBuffer
    /** The metadata sidecar as a JSON string. */
    sidecar: string
}

/**
 * The template fields shared by events and labels, taken from a live annotation: the fields that describe it, and
 * of its state only what a re-import needs (a lock, a hidden state, the matching name), never the asset's runtime.
 * @param annotation - The resource annotation.
 */
function annotationTemplate (annotation: BiosignalAnnotationEvent | BiosignalResource['labels'][number]) {
    return {
        annotator: annotation.annotator || undefined,
        codes: annotation.codes && Object.keys(annotation.codes).length ? { ...annotation.codes } : undefined,
        label: annotation.label || undefined,
        locked: annotation.locked || undefined,
        name: annotation.name || undefined,
        priority: annotation.priority,
        text: annotation.text || undefined,
        value: annotation.value,
        visible: annotation.visible === false ? false : undefined,
    }
}

/**
 * Reduce a resource event to the template the sidecar carries. An event's standardized codes ride along, which is
 * what lets the platform resolve the event to its own vocabulary without translating the text.
 * @param event - The resource event.
 */
function eventTemplate (event: BiosignalAnnotationEvent): AnnotationEventTemplate {
    return {
        ...annotationTemplate(event),
        background: event.background,
        channels: [...(event.channels || [])],
        class: event.class,
        duration: event.duration,
        start: event.start,
    }
}

/**
 * The record-channel indices a montage channel's `active` property draws on.
 * @param active - The `active` property of a montage channel.
 */
function activeSources (active: number | DerivedChannelProperties | undefined): number[] {
    if (active === undefined) {
        return []
    }
    const entries = typeof active === 'number'
                    ? [active]
                    : active.map(entry => (Array.isArray(entry) ? entry[0] : entry))
    return entries.filter(index => typeof index === 'number' && index !== NOT_MAPPED)
}

/**
 * Re-express event channel references against the resource's channel list. An event refers to its channels as they
 * exist in the record montage: a number is a position in that montage, which differs from the channel-list index
 * wherever the montage leaves a channel out, and becomes the index of the channel it maps to. A string is a channel
 * name and stays as it is, since the source channels carry the record montage's names. An event none of whose
 * references maps to a channel is dropped, since an empty list would make it an event on every channel. Without a
 * record montage the references already are channel-list indices.
 * @param events - The event templates.
 * @param montage - The resource's record montage, if it has one.
 */
function eventsAgainstSources (events: AnnotationEventTemplate[], montage: BiosignalMontage | null) {
    if (!montage) {
        return events
    }
    return events.flatMap(event => {
        if (!event.channels?.length) {
            return [event]
        }
        const channels = [] as (number | string)[]
        for (const ref of event.channels) {
            if (typeof ref === 'string') {
                channels.push(ref)
                continue
            }
            for (const index of activeSources(montage.channels[ref]?.active)) {
                if (!channels.includes(index)) {
                    channels.push(index)
                }
            }
        }
        return channels.length ? [{ ...event, channels }] : []
    })
}

/**
 * The name each channel-list index carries in the record montage, which is what an event's string references match.
 * Only a montage channel drawing on exactly one source names that source.
 * @param montage - The resource's record montage, if it has one.
 */
function recordMontageNames (montage: BiosignalMontage | null) {
    const names = new Map<number, string>()
    for (const channel of montage?.channels || []) {
        const sources = activeSources(channel?.active)
        if (sources.length === 1 && channel.name && !names.has(sources[0])) {
            names.set(sources[0], channel.name)
        }
    }
    return names
}

/**
 * Reduce a resource label to the template the sidecar carries.
 * @param label - The resource label.
 */
function labelTemplate (label: BiosignalResource['labels'][number]): AnnotationLabelTemplate {
    return {
        ...annotationTemplate(label),
        class: label.class,
    }
}

export default class EdfExporter extends GenericStudyExporter implements FileFormatExporter {
    /** Monotonic counter for correlating worker encode requests with their responses. */
    protected _commissionCount = 0
    /** Optional factory for an encode worker; when set, encoding runs off the main thread. */
    protected _getWorker: (() => Worker | null) | null = null

    constructor () {
        super('EdfExporter', 'edf', 'Exports a recording as a de-identified EDF file with a metadata sidecar.')
    }

    get digitalRange (): [number, number] {
        return [EdfEncoder.DIGITAL_MIN, EdfEncoder.DIGITAL_MAX]
    }

    /** Run the pure encode step, off the main thread when an encode worker is available. */
    protected async _encode (payload: EdfEncodePayload): Promise<EdfExportResult | null> {
        const worker = this._getWorker?.() || null
        if (!worker) {
            return encodePayload(payload)
        }
        return this._encodeViaWorker(worker, payload)
    }

    /** Post the encode payload to a worker and await the encoded result. */
    protected _encodeViaWorker (worker: Worker, payload: EdfEncodePayload): Promise<EdfExportResult | null> {
        return new Promise(resolve => {
            const rn = `${this.id}:${++this._commissionCount}`
            const handler = (event: MessageEvent) => {
                const data = event.data as {
                    rn?: string
                    success?: boolean
                    edf?: ArrayBuffer
                    sidecar?: string
                    error?: string
                }
                if (data?.rn !== rn) {
                    return
                }
                worker.removeEventListener('message', handler)
                if (data.success && data.edf !== undefined && data.sidecar !== undefined) {
                    resolve({ edf: data.edf, sidecar: data.sidecar })
                } else {
                    Log.error(`EDF worker encoding failed: ${data.error || 'unknown error'}.`, SCOPE)
                    resolve(null)
                }
            }
            worker.addEventListener('message', handler)
            // Transfer the (distinct) signal buffers so the potentially large signal data is not copied.
            const transfer = [...new Set(payload.signals.map(signal => signal.buffer))]
            worker.postMessage({ action: 'encode', rn, payload }, transfer)
        })
    }

    /** Resolve the currently active biosignal resource from the application runtime, or null if none is available. */
    protected _getActiveResource (): BiosignalResource | null {
        const runtime = (window as unknown as {
            __EPICURRENTS__?: { RUNTIME?: { APP?: { activeDataset?: { activeResources?: unknown[] } } } }
        }).__EPICURRENTS__?.RUNTIME
        const resources = runtime?.APP?.activeDataset?.activeResources || []
        const resource = resources.find(
            r => typeof (r as { getAllRawSignals?: unknown }).getAllRawSignals === 'function'
        )
        return (resource as BiosignalResource) || null
    }

    /** Trigger a browser download of the given data on the main thread. */
    protected _download (data: BlobPart, fileName: string, mimeType: string) {
        const blob = new Blob([data], { type: mimeType })
        const url = URL.createObjectURL(blob)
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = fileName
        document.body.appendChild(anchor)
        anchor.click()
        anchor.remove()
        URL.revokeObjectURL(url)
    }

    /**
     * Gather a serializable encode payload from the given resource: physical signals (in base units) plus the metadata
     * the encoder needs. This is the resource- and runtime-dependent half of the export; the payload it produces can be
     * encoded on the main thread or handed to a worker. The signals, events and interruptions pass through core's
     * `applyExportSelection`, with the selection in the options or, without one, the whole recording.
     * @param resource - The decoded biosignal resource to read.
     * @param options - Export options.
     * @returns The encode payload, or null if the resource could not be read or the selection could not be applied.
     */
    protected async _gatherPayload (
        resource: BiosignalResource,
        options: EdfExportOptions
    ): Promise<EdfEncodePayload | null> {
        if (!resource.channels.length) {
            Log.error(`Cannot export resource with no channels.`, SCOPE)
            return null
        }
        const selection = options.selection || {}
        if (selection.samplingRate !== undefined && !Number.isInteger(selection.samplingRate)) {
            Log.error(
                `Cannot export at ${selection.samplingRate} Hz: EDF records last one second, so the output rate must ` +
                `be a whole number of hertz.`,
                SCOPE
            )
            return null
        }
        // Only real signal channels are exported. Meta channels (the EDF Annotations channel, unitless channels)
        // carry no numeric signal and are excluded. Their original index is kept because `getAllRawSignals` returns
        // signals aligned with the full channel list.
        const signalChannels = resource.channels
            .map((channel, index) => ({ channel, index }))
            .filter(({ channel }) => channel.modality !== 'meta' && (channel.samplingRate || 0) > 0)
        if (!signalChannels.length) {
            Log.error(`Cannot export resource: it has no encodable signal channels.`, SCOPE)
            return null
        }
        // Bound the amount of data to request by the shortest whole-second span across the signal channels.
        let maxSeconds = Number.POSITIVE_INFINITY
        for (const { channel } of signalChannels) {
            maxSeconds = Math.min(maxSeconds, Math.floor(channel.sampleCount/channel.samplingRate))
        }
        if (!Number.isFinite(maxSeconds) || maxSeconds <= 0) {
            Log.error(`Cannot determine a valid recording length for export.`, SCOPE)
            return null
        }
        // Fetch signals from the service only if some channel does not already hold its full cached signal. The whole
        // recording is read even for a narrower range, because the cache is indexed in data time and the transform
        // cuts the range from it.
        const needsFetch = signalChannels.some(({ channel }) => !channel.signal?.length)
        const fetched = needsFetch ? await resource.getAllRawSignals([0, maxSeconds]) : null
        const signalsByIndex = new Map<number, Float32Array>()
        for (const { channel, index } of signalChannels) {
            const source = channel.signal?.length ? channel.signal : fetched?.signals[index]?.data
            if (!source?.length) {
                Log.error(`Missing signal data for channel ${index} (${channel.label}).`, SCOPE)
                return null
            }
            signalsByIndex.set(index, source instanceof Float32Array ? source : Float32Array.from(source))
        }
        const names = recordMontageNames(resource.recordMontage)
        const sources = resource.channels.map((channel, index): SignalExportSourceChannel => ({
            label: channel.label,
            modality: channel.modality,
            name: names.get(index) ?? channel.name,
            sampleCount: signalsByIndex.get(index)?.length ?? 0,
            samplingRate: channel.samplingRate,
            signal: signalsByIndex.get(index),
            unit: channel.unit,
        }))
        // The selection's amplitude ranges are in each channel's unit, the signals in base units: the transform clips
        // with ranges scaled to the signal, and the encoder writes the ranges as given into the header.
        const outputs: SignalExportChannel[] = selection.channels
                                                  ?? signalChannels.map(({ index }) => ({ source: index }))
        const unitRanges = outputs.map(output => output.amplitudeRange ?? selection.amplitudeRange)
        const result = applyExportSelection(
            {
                channels: sources,
                events: eventsAgainstSources(resource.events.map(eventTemplate), resource.recordMontage),
                interruptions: resource.interruptions.map(({ start, duration }): [number, number] => [start, duration]),
            },
            {
                channels: outputs.map((output, i) => {
                    const range = unitRanges[i]
                    const scale = getSignalScale(resource.channels[output.source]?.unit || '') || 1
                    return {
                        ...output,
                        amplitudeRange: range ? [range[0]*scale, range[1]*scale] : undefined,
                    }
                }),
                range: selection.range,
                samplingRate: selection.samplingRate,
            }
        )
        if ('violations' in result) {
            for (const violation of result.violations) {
                Log.error(`Cannot export the selection: ${violation.message}`, SCOPE)
            }
            return null
        }
        // Determine the record count as the largest whole second every signal channel actually covers.
        let recordCount = Number.POSITIVE_INFINITY
        for (const output of result.channels) {
            recordCount = Math.min(recordCount, Math.floor(output.signal.length/output.samplingRate + 1e-9))
        }
        if (!Number.isFinite(recordCount) || recordCount <= 0) {
            Log.error(`Cannot export resource: no full data records available.`, SCOPE)
            return null
        }
        const payloadChannels: EdfEncodePayload['channels'] = []
        const signals: Float32Array[] = []
        result.channels.forEach((output, i) => {
            const channel = resource.channels[output.source]
            // A downsampled channel went through a new low-pass, which the header's prefiltering has to state.
            const lowpassFilter = output.samplingRate < channel.samplingRate
                                  ? Math.min(
                                        channel.lowpassFilter ?? Number.POSITIVE_INFINITY,
                                        DOWNSAMPLE_CUTOFF_FRACTION*output.samplingRate
                                    )
                                  : channel.lowpassFilter
            // Only whole records are written, so the channel states the samples the file holds.
            const signal = output.signal.subarray(0, Math.round(recordCount*output.samplingRate))
            signals.push(signal)
            payloadChannels.push({
                amplitudeRange: unitRanges[i],
                highpassFilter: channel.highpassFilter,
                label: output.label,
                lowpassFilter,
                // The source channel modality is generic ('signal'); derive the real type from the label (e.g. an
                // "EEG C3" label yields 'eeg'), falling back to the recording modality then the channel's own value.
                modality: extractSignalModality({ label: channel.label })
                          || resource.modality
                          || channel.modality,
                // A relabelled channel does not carry its source name, which would restore what the label replaced.
                name: output.label === channel.label ? channel.name : output.label,
                notchFilter: channel.notchFilter,
                sampleCount: signal.length,
                samplingRate: output.samplingRate,
                sensitivity: channel.sensitivity,
                unit: channel.unit,
            })
        })
        // Subject identifiers come from the original study header (blanked later if the file is de-identified).
        const sourceHeader = resource.source?.meta?.header as Partial<BiosignalHeaderRecord> | undefined
        const startTime = sourceHeader?.recordingStartTime ?? resource.startTime ?? null
        // The file starts where the range does.
        const rangeStart = startTime ? new Date(startTime.getTime() + result.range.recording[0]*1000) : null
        return {
            deidentify: options.deidentify ?? true,
            deidentifySidecar: options.deidentifySidecar ?? false,
            channels: payloadChannels,
            dither: options.dither ?? false,
            embedFooter: options.embedFooter ?? false,
            events: result.events,
            labels: resource.labels.map(labelTemplate),
            interruptions: result.interruptions,
            modality: (resource.modality || 'eeg') as EdfRecordingType,
            recordCount,
            removeMetadataKeys: options.removeMetadataKeys ?? [],
            signals,
            subject: {
                patientId: sourceHeader?.patientId ?? null,
                recordingId: sourceHeader?.recordingId ?? null,
                recordingStartTime: rangeStart ? rangeStart.toISOString() : null,
            },
        }
    }

    /**
     * Encode the given resource into a de-identified EDF file and a metadata sidecar. This is the format-agnostic core
     * of the exporter: it reads physical signals and metadata from the decoded resource, so it works regardless of the
     * source file format. The encoding step itself is delegated to {@link encodePayload}, which can also run in a
     * worker.
     * @param resource - The decoded biosignal resource to encode.
     * @param options - Export options.
     * @returns The EDF bytes and sidecar JSON, or null if encoding failed.
     */
    async encodeResource (
        resource: BiosignalResource,
        options: EdfExportOptions = {}
    ): Promise<EdfExportResult | null> {
        const payload = await this._gatherPayload(resource, options)
        if (!payload) {
            return null
        }
        return this._encode(payload)
    }

    /**
     * Convert a decoded-but-inactive biosignal resource into a de-identified EDF file and metadata sidecar. This is the
     * direct import→export conversion entry point: a study loader produces the resource (via `getResource`) without
     * activating it, then this method caches its raw signals through the lightweight
     * {@link BiosignalResource.loadAndCacheSignals} path — skipping the SAB allocation, default montages, and
     * rolling-window machinery that full activation would incur — before encoding. Use this instead of
     * {@link exportActiveResource} when converting a resource that is not the runtime's active recording.
     * @param resource - The decoded (not necessarily activated) biosignal resource to convert.
     * @param options - Export options.
     * @returns The EDF bytes and sidecar JSON, or null if caching or encoding failed.
     */
    async convertResource (
        resource: BiosignalResource,
        options: EdfExportOptions = {}
    ): Promise<EdfExportResult | null> {
        const cached = await resource.loadAndCacheSignals()
        if (!cached) {
            Log.error(`Cannot convert resource: its signals could not be cached.`, SCOPE)
            return null
        }
        return this.encodeResource(resource, options)
    }

    /**
     * Provide a factory for an encode worker. When set, the heavy encoding step runs off the main thread and the
     * finished EDF bytes are transferred back for download. Pass null to encode on the main thread.
     * @param getWorker - Factory returning a worker (or null to disable).
     */
    setWorkerOverride (getWorker: (() => Worker | null) | null) {
        this._getWorker = getWorker
    }

    exportStudyToDataset (_dataset: MediaDataset, _path: string): Promise<void> {
        // Batch export to a dataset (with optional embedded footer) is a later addition.
        Log.error(`Exporting an EDF study directly to a dataset is not yet supported.`, SCOPE)
        return Promise.resolve()
    }

    /**
     * Encode the currently active biosignal resource without downloading anything. The host can use this to control
     * the download flow (e.g. download the EDF first, then prompt for the sidecar).
     * @param options - Export options.
     * @returns The EDF bytes, the sidecar JSON, and a suggested base file name, or null if there is nothing to export.
     */
    async exportActiveResource (
        options: EdfExportOptions = {}
    ): Promise<(EdfExportResult & { fileName: string }) | null> {
        const resource = this._getActiveResource()
        if (!resource) {
            Log.error(`No active biosignal resource is available to export.`, SCOPE)
            return null
        }
        const result = await this.encodeResource(resource, options)
        if (!result) {
            return null
        }
        return { ...result, fileName: (resource.name || 'recording').replace(/\.[^.]+$/, '') }
    }

    /**
     * Export the active biosignal resource as a de-identified EDF file, and download the metadata sidecar alongside it.
     * A one-shot download of both artifacts; hosts that want a staged flow should use {@link exportActiveResource}.
     * @param options - Export options.
     */
    async exportStudyToFileSystem (options: EdfExportOptions = {}): Promise<void> {
        const result = await this.exportActiveResource(options)
        if (!result) {
            return
        }
        this._download(result.edf, `${result.fileName}.edf`, 'application/octet-stream')
        this._download(result.sidecar, `${result.fileName}.edf.json`, 'application/json')
    }
}
