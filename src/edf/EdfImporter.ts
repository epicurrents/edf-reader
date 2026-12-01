/**
 * Epicurrents EDF importer.
 * @package    epicurrents/edf-reader
 * @copyright  2023 Sampsa Lohi
 * @license    Apache-2.0
 */

import { GenericBiosignalHeader, GenericStudyImporter } from '@epicurrents/core'
import { secondsToTimeString } from '@epicurrents/core/util'
import type {
    ConfigReadSignals,
    ConfigReadUrl,
    SignalStudyImporter,
    StudyContextFile,
    StudyFileContext,
} from '@epicurrents/core/types'
import EdfDecoder from './EdfDecoder'
import EdfWorkerSubstitute from './EdfWorkerSubstitute'
import { headerToBiosignalHeader } from '#util'
import { ConfigReadEdfHeader, type EdfHeader, type EdfHeaderSignal } from '#types'
import { Log } from 'scoped-event-log'
import InlineEdfWorker from '../workers/edf.worker.ts?worker&inline'

const SCOPE = 'EdfImporter'

export default class EdfImporter extends GenericStudyImporter implements SignalStudyImporter {
    protected _decoder = new EdfDecoder()
    protected _useSAB: boolean

    constructor (useSAB = false) {
        const fileTypeAssocs = [
            {
                accept: {
                    'application/octet-stream': ['.edf', '.bdf'],
                },
                description: 'European data format EDF/BDF',
            },
        ]
        super(SCOPE, [], fileTypeAssocs)
        this._useSAB = useSAB
    }

    protected override _getWorkerSubstitute (): Worker {
        return new EdfWorkerSubstitute()
    }

    protected _readSignalInfo (source: ArrayBuffer, config?: ConfigReadSignals) {
        this._decoder.appendInput(source)
        this._decoder.decodeHeader()
        const fullHeader = this._decoder.output
        // We should not have loaded large files with decoder, so cache the whole signal data.
        const totalRecords = fullHeader.dataUnitCount
        const signals = []
        for (let i=0; i<fullHeader.signalCount; i++) {
            const label = fullHeader.getSignalLabel(i) || ''
            const unitLow = fullHeader.getSignalPhysicalUnit(i)?.toLowerCase()
            const modality = config?.signals
                           ? config.signals[i]?.modality
                           // EDF Annotations are always a meta channel. Also treat channels without a unit as meta.
                           : label.toLowerCase() === 'edf annotations' || !unitLow?.trim().length
                             ? 'meta'
                             : 'signal'
            // Try to determine record start.
            const sigData = {
                label,
                name: label,
                modality,
                samplingRate: fullHeader.getSignalSamplingFrequency(i) || 0,
                sensitivity: 0,
                signal: new Float32Array(),
                unit: fullHeader.getSignalPhysicalUnit(i) || '',
                samplesPerRecord: fullHeader.getSignalNumberOfSamplesPerRecord(i) || 0,
                sampleCount: 0,
                scale: 0,
                physicalMin: fullHeader.getSignalPhysicalMin(i) || 0,
                physicalMax: fullHeader.getSignalPhysicalMax(i) || 0,
                filter: fullHeader.getSignalPrefiltering(i) || '',
                transducer: fullHeader.getSignalTransducerType(i) || '',
            } as EdfHeaderSignal
            sigData.sampleCount = sigData.samplesPerRecord*totalRecords
            // Check signal for validity.
            signals.push(sigData)
        }
        const meta = this._study.meta as {
            channels: EdfHeaderSignal[]
            header: GenericBiosignalHeader
            formatHeader: EdfHeader
        }
        meta.channels = signals
        meta.header = headerToBiosignalHeader(fullHeader.header)
        meta.formatHeader = fullHeader.header
        // Always overwrite study format and type with EDF/biosignal.
        this._study.format = 'edf'
        this._study.modality = 'signal'
    }

    getFileTypeWorker (override?: string): Worker | null {
        if (override === 'substitute') {
            return this._getWorkerSubstitute()
        }
        const getWorkerOverride = this._workerOverrides.get(override || 'edf')
        const worker = getWorkerOverride ? getWorkerOverride() : new InlineEdfWorker()
        if (!getWorkerOverride) {
            Log.registerWorker(worker)
        }
        return worker
    }

    async importFile (source: File | StudyFileContext, config?: ConfigReadUrl) {
        const file = (source as StudyFileContext).file || source as File
        const fileType = file.name.endsWith('.bdf') ? 'bdf' : 'edf'
        const fileDesig = fileType.toUpperCase()
        Log.debug(`Loading ${fileDesig} from file ${file.webkitRelativePath || file.name}.`, SCOPE)
        const studyFile = {
            file: file,
            format: fileType,
            mime: config?.mime || file.type || null,
            name: config?.name || file.name || '',
            partial: false,
            range: [],
            role: 'data',
            modality: 'signal',
            url: config?.url || URL.createObjectURL(file),
        } as StudyContextFile
        try {
            // Load header part from the EDF file into the study.
            const mainHeader = file.slice(0, 256)
            const edfHeader = await this.readHeader(await mainHeader.arrayBuffer())
            if (!edfHeader) {
                Log.error(`Could not load ${fileDesig} header from the given file.`, SCOPE)
                return null
            }
            const fullHeader = file.slice(256, (edfHeader.signalCount + 1)*256)
            this._readSignalInfo(await fullHeader.arrayBuffer(), config?.signalReader)
        } catch (e: unknown) {
            Log.error(`${fileDesig} header parsing error: ${(e as Error).message}.`, SCOPE, e as Error)
            return null
        }
        this._study.files.push(studyFile)
        return studyFile
    }

    async importUrl (source: string | StudyFileContext, config?: ConfigReadUrl) {
        const url = (source as StudyFileContext).url || source as string
        const fileType = config?.name?.endsWith('.bdf') || url.endsWith('.bdf') ? 'bdf' : 'edf'
        const fileDesig = fileType.toUpperCase()
        Log.debug(`Loading ${fileDesig} from url ${url}.`, SCOPE)
        const studyFile = {
            file: null,
            format: fileType,
            mime: config?.mime || null,
            name: config?.name || '',
            partial: false,
            range: [],
            role: 'data',
            modality: 'signal',
            url: config?.url || url,
        } as StudyContextFile
        try {
            // Load the fixed 256-byte header first. _fetchArrayBuffer checks response.ok, so an
            // error body is never parsed as a header — a garbage signalCount would otherwise drive
            // a wrong/huge second range request.
            const edfHeader = await this.readHeader(
                await this._fetchArrayBuffer(url, { authHeader: config?.authHeader, range: [0, 255] })
            )
            if (!edfHeader) {
                Log.error(`Could not load ${fileDesig} header from the given URL.`, SCOPE)
                return null
            }
            // Load the full header including per-signal info, sized from the signal count.
            this._readSignalInfo(
                await this._fetchArrayBuffer(url, {
                    authHeader: config?.authHeader,
                    range: [256, (edfHeader.signalCount + 1)*256 - 1],
                }),
                config?.signalReader,
            )
        } catch (e: unknown) {
            Log.error(`${fileDesig} header parsing error: ${(e as Error).message}.`, SCOPE, e as Error)
            return null
        }
        this._study.files.push(studyFile)
        return studyFile
    }

    /**
     * Parse the fixed part of an EDF/BDF header record — everything up to the per-signal block.
     *
     * The per-signal block is read separately, because its size follows from the signal count this
     * parse reports, and `_readSignalInfo` is what puts it into the study. A configuration naming
     * signals therefore has nothing to act on here.
     * @param source - The first 256 bytes of the file.
     * @param _config - Accepted for the importer interface; this reader takes nothing from it.
     * @returns The parsed EDF header, or null if the bytes could not be parsed as one.
     */
    readHeader (source: ArrayBuffer, _config?: ConfigReadEdfHeader): Promise<EdfHeader | null> {
        this._decoder.setInput(source)
        const header = this._decoder.decodeHeader(true)
        if (!header) {
            return Promise.resolve(null)
        }
        const edfRecording = this._decoder.output
        const recType = edfRecording.isEdfPlus && edfRecording.isDiscontinuous
                        ? `EDF/BDF+ (discontinuous) file header parsed:`
                        : edfRecording.isEdfPlus
                        ? `EDF/BDF+ (continuous) file header parsed:`
                        : `EDF/BDF file header parsed:`
        Log.debug([
                recType,
                `${edfRecording.signalCount} signals,`,
                `${edfRecording.dataUnitCount} records,`,
                `${edfRecording.dataUnitDuration} seconds/record,`,
                `${secondsToTimeString(edfRecording.totalDuration) as string} duration.`,
            ], SCOPE
        )
        return Promise.resolve(header)
    }
}
