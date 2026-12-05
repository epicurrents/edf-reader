/**
 * Original code
 * Author      Jonathan Lurie - http://me.jonahanlurie.fr
 * License     MIT
 * Link        https://github.com/jonathanlurie/edfdecoder
 * Lab         MCIN - http://mcin.ca/ - Montreal Neurological Institute
 *
 * Modifications:
 * @package    epicurrents/edf-reader
 * @copyright  2023 Sampsa Lohi
 * @license    Apache-2.0
 */

import { GenericAsset } from '@epicurrents/core'
import {
    getSignalScale,
    NUMERIC_ERROR_VALUE,
    safeObjectFrom ,
} from '@epicurrents/core/util'
import EdfHeaderRecord from '#edf/EdfHeaderRecord'
import type {
    AnnotationEventTemplate,
    FileDecoder,
    SignalInterruptionMap,
    SignalTimingConflict,
} from '@epicurrents/core/types'
import { type EdfHeader, type EdfSignalInfo } from '#types'
import { unpackString } from 'byte-data'
import { Log } from 'scoped-event-log'

const SCOPE = 'EdfDecoder'
/**
 * EdfDecoder is used to decode an European/Biosemi Data Format file (or rather a buffer extracted from a said file).
 * It supports both the original (EDF/BDF) and the extended specification (EDF+/BDF+).
 *
 * To specify the input, use the method `setInput(buffer: ArrayBuffer)`. Decoding is started with the method `decode()`.
 *
 * Decoded result can be accessed via the property `output`.
 *
 * If the output is `null`, the parser was not able to decode the file.
 */
export default class EdfDecoder implements FileDecoder {
    private _dataFormat = 'edf'
    private _inputBuffer = null as null | ArrayBuffer
    private _output = null as null | EdfHeaderRecord
    /**
     * Create an EdfDecoder. If a buffer is provided, it will immediately be set as the input buffer for this decoder.
     * @param buffer - ArrayBuffer to use as input (optional).
     * @param header - Already decoded EDF header (optional).
     */
    constructor (buffer?: ArrayBuffer, header?: EdfHeader) {
        if (buffer) {
            this.setInput(buffer, header?.dataFormat)
        }
        if (header?.dataFormat) {
            this._dataFormat = header.dataFormat
        }
        if (header) {
            this._output = new EdfHeaderRecord(header, undefined, undefined, undefined, undefined, header.dataFormat)
        }
    }

    /**
    * The output as an object. The output contains the the header (Object) and either the raw (digital) signal as an
    * Int16Array or the physical (scaled) signal as a Float32Array.
    * @returns The output.
    */
    get output () {
        return this._output as EdfHeaderRecord
    }

    appendInput (buffer: ArrayBuffer) {
        if (!this._inputBuffer) {
            this._inputBuffer = buffer
            return
        }
        const inputView = new Uint8Array(this._inputBuffer)
        const newView = new Uint8Array(buffer)
        const totalView = new Uint8Array(inputView.length + newView.length)
        totalView.set(inputView)
        totalView.set(newView, inputView.length)
        this._inputBuffer = totalView.buffer
    }

    decode () {
        const header = this.decodeHeader()
        if (!header) {
            Log.error(`Decoding EDF file was aborted because of header decoding error.`, SCOPE)
            return null
        }
        const decoded = this.decodeData(header)
        const data = decoded?.signals
        if (!data) {
            Log.error(`Decoding EDF file was aborted because of data decoding error.`, SCOPE)
            return null
        }
        if (decoded?.timingConflict) {
            const conflict = decoded.timingConflict
            Log.warn(
                `${header.dataFormat.toUpperCase()} file has overlapping record starts, file data may be corrupted ` +
                `(expected start time ${conflict.expectedStart} in data record ${conflict.dataUnit}, ` +
                `got ${conflict.actualStart}).`,
            SCOPE)
        }
        return { data: data, header: header }
    }

    /**
    * Decode EDF file data. Can only be called after the header is decoded or a header object is provided.
    * @param header - EDF header to use instead of stored header.
    * @param buffer - Buffer to use instead of stored buffer data (optional).
    * @param dataOffset - Byte offset the first record starts at; the header's own byte size by default.
    * @param startRecord - Record number at dataOffset (default 0).
    * @param range - Range of records to decode from buffer (optional, but required if a buffer is provided).
    * @param priorOffset - Total interruption time before the buffer starts, in seconds (optional, default 0).
    * @param returnRaw - Return the raw digital signals instead of the physical ones (default false).
    * @returns The decoded signals with any annotations and interruptions found, or null if decoding failed.
    */
    decodeData (
        header: EdfHeader | null,
        buffer?: ArrayBuffer,
        dataOffset = -1,
        startRecord = 0,
        range?: number,
        priorOffset = 0,
        returnRaw = false
    ) {
        const dataBuffer = buffer || this._inputBuffer
        const useHeaders = header || this._output?.header
        if (!useHeaders) {
            Log.error('Cannot decode EDF/BDF data: header has not been decoded yet!', SCOPE)
            return null
        } else if (header) {
            this._dataFormat = header.dataFormat
        }
        const format = this._dataFormat.toUpperCase()
        if (!dataBuffer) {
            Log.error(`Cannot decode ${format} data: an input buffer must be specified!`, SCOPE)
            return null
        }
        const nRecs = useHeaders.dataRecordCount
        if (range && range > nRecs) {
            Log.error(`Cannot decode ${format} data: given range is out of record bounds!`, SCOPE)
            return null
        }
        if (buffer !== undefined && range === undefined) {
            Log.error(`Cannot decode ${format} data: range must be specified if buffer is specified!`, SCOPE)
            return null
        }
        // Samples are little-endian two's complement integers: 16-bit in EDF, 24-bit in BDF.
        const sampleBits = this._dataFormat.startsWith('bdf') ? 24 : 16
        const bytesPerSample = sampleBits/8
        const annotationProto = {
            annotator: null,
            background: false,
            channels: [],
            class: 'event',
            duration: 0,
            // `label` is left out: the value doubles as it.
            priority: 0,
            start: 0,
            text: '',
            value: '',
        } as AnnotationEventTemplate
        // Annotation parsing helper methods.
        type AnnotationFields = {
            /** Data record start time in seconds. */
            recordStart: number
            /** Annotations in this data record. */
            fields: {
                /** Annotation duration on seconds. */
                duration: number
                /** Annotation text parts. */
                entries: string[]
                /** Annotation start time in seconds. */
                startTime: number
            }[]
        }
        // UTF-8 decoder for the annotation text parts.
        const annotationDecoder = new TextDecoder('utf8')
        const getAnnotationFields = (
            startFrom: number,
            recordLen: number,
            existing?: AnnotationFields
        ): AnnotationFields => {
            const annotations = existing || {
                recordStart: NUMERIC_ERROR_VALUE,
                fields: [],
            }
            const fieldProps = {
                startTime: NUMERIC_ERROR_VALUE,
                duration: NUMERIC_ERROR_VALUE,
                entries: [] as string[],
            } as AnnotationFields['fields'][0]
            // Create a view to the underlying buffer.
            const byteArray = new Uint8Array(
                dataBuffer.slice(startFrom, startFrom + recordLen)
            )
            let fieldStart = 0
            let durationNext = false
            for (let i=0; i<recordLen; i++) {
                if (byteArray[i] === 20) {
                    // Field end byte.
                    if (fieldProps.startTime === NUMERIC_ERROR_VALUE) {
                        const startTime = unpackString(byteArray, fieldStart, i)
                        if (!startTime) {
                            throw new Error(`${format} data record start time resolved as falsy.`)
                        }
                        fieldProps.startTime = parseFloat(startTime)
                        if (annotations.recordStart === NUMERIC_ERROR_VALUE && byteArray[i+1] === 20) {
                            annotations.recordStart = fieldProps.startTime
                            // Skip the additional x20 byte.
                            i++
                        }
                    } else if (durationNext) {
                        const duration = unpackString(byteArray, fieldStart, i)
                        if (!duration) {
                            throw new Error(`${format} annotation duration resolved as falsy.`)
                        }
                        fieldProps.duration = parseFloat(duration)
                        durationNext = false
                    } else {
                        // Decode annotation text part in UTF-8.
                        fieldProps.entries.push(
                            annotationDecoder.decode(dataBuffer.slice(startFrom + fieldStart, startFrom + i))
                        )
                    }
                    fieldStart = i + 1
                } else if (byteArray[i] === 21) {
                    // Duration delimiter byte.
                    // This delimiter must follow a start time field.
                    const startTime = unpackString(byteArray, fieldStart, i)
                    if (!startTime) {
                        throw new Error(`${format} annotation start time resolved as falsy.`)
                    }
                    fieldProps.startTime = parseFloat(startTime)
                    durationNext = true
                    fieldStart = i + 1
                } else if (byteArray[i] === 0) {
                    // End of annotation.
                    if (fieldProps.entries.length) {
                        annotations.fields.push({
                            startTime: fieldProps.startTime,
                            duration: fieldProps.duration,
                            entries: [...fieldProps.entries],
                        })
                    }
                    if (byteArray[i+1] === 0) {
                        // No more annotations in this record.
                        break
                    }
                    fieldProps.startTime = NUMERIC_ERROR_VALUE
                    fieldProps.duration = 0
                    fieldProps.entries = []
                    fieldStart = i + 1
                }
            }
            return annotations
        }
        const nDataRecords = Math.round(range ? range : useHeaders.dataRecordCount)
        // One array per signal spanning every decoded record, holding either the digital (raw) or the physical values.
        const signals = new Array(useHeaders.signalCount) as Float32Array[]
        const annotations = [] as AnnotationEventTemplate[]
        const annotationSignals = [] as number[]
        const annoSignalLabel = `${this._dataFormat.substring(0, 3)} annotations`
        // Allocate the signals, marking possible EDF Annotations channels.
        for (let i=0; i<useHeaders.signalCount; i++) {
            if (
                useHeaders.isPlus &&
                useHeaders.signalInfo[i].label.toLowerCase() === annoSignalLabel
            ) {
                annotationSignals.push(i)
            }
            signals[i] = new Float32Array(nDataRecords*useHeaders.signalInfo[i].sampleCount)
        }
        // A record start within half the shortest sample interval of the expected one counts as on time, since no
        // sample can be placed more finely, and a start time written with limited decimals stays within it.
        let maxSampleCount = 0
        for (let i=0; i<useHeaders.signalCount; i++) {
            if (!annotationSignals.includes(i)) {
                maxSampleCount = Math.max(maxSampleCount, useHeaders.signalInfo[i].sampleCount)
            }
        }
        const startTolerance = maxSampleCount > 0 && useHeaders.dataRecordDuration > 0
                               ? 0.5*useHeaders.dataRecordDuration/maxSampleCount
                               : 1e-6
        const interruptions = new Map<number, number>() as SignalInterruptionMap
        // A view over the whole buffer, taken once; the sample reads below are offset into it.
        const dataView = new Uint8Array(dataBuffer)
        /**
         * The little-endian two's complement sample at byte `pos`. A sample running past the end of the buffer reads as
         * NaN rather than as a value assembled from the bytes that are there.
         */
        const readSample = (bytes: Uint8Array, pos: number) => {
            if (pos + bytesPerSample > bytes.length) {
                return NaN
            }
            const value = bytesPerSample === 3
                          ? bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16)
                          : bytes[pos] | (bytes[pos + 1] << 8)
            // Shift the sign bit into bit 31 and back to extend it.
            return (value << (32 - sampleBits)) >> (32 - sampleBits)
        }
        let startCorrection = 0
        let timingConflict = undefined as SignalTimingConflict | undefined
        if (dataOffset === -1) {
            dataOffset = useHeaders.headerRecordBytes
        }
        // The raw data is a list of records containing a chunk of each signal.
        for (let r=0; r<nDataRecords; r++) {
            const expectedRecordStart = (startRecord + r)*useHeaders.dataRecordDuration + priorOffset
            // Read the record for each signal.
            let recAnnotations = null as AnnotationFields | null
            for (let i=0; i<useHeaders.signalCount; i++) {
                const sigInfo = useHeaders.signalInfo[i]
                const nSamples = sigInfo.sampleCount
                const nBytes = nSamples*bytesPerSample
                const scale = getSignalScale(sigInfo.physicalUnit)
                let isAnnotation = false
                // Process annotation signal differently.
                if (annotationSignals.includes(i)) {
                    const parsed = getAnnotationFields(dataOffset, nBytes, recAnnotations || undefined)
                    const dataPos = (startRecord + r)*useHeaders.dataRecordDuration
                    // Save possible discontinuity in signal data as an interruption.
                    // Avoid floating point precision errors.
                    const equalToPrecision = Math.abs(parsed.recordStart - expectedRecordStart) < startTolerance
                    if (useHeaders.discontinuous && parsed.recordStart > expectedRecordStart && !equalToPrecision) {
                        // We must use data time instead of recording time as interruption start position because the
                        // data record timestamp cannot always be trusted.
                        interruptions.set(dataPos, parsed.recordStart - expectedRecordStart)
                        priorOffset += parsed.recordStart - expectedRecordStart
                    } else if (parsed.recordStart < expectedRecordStart + startCorrection && !equalToPrecision) {
                        // Report the first overlap only; the caller decides how to tell the user, once per file
                        // rather than once per decoded part.
                        if (!timingConflict) {
                            timingConflict = {
                                actualStart: parsed.recordStart,
                                dataUnit: r + startRecord,
                                expectedStart: expectedRecordStart,
                            }
                        }
                        // Don't flag every record after the overlap, which all start equally early.
                        startCorrection = parsed.recordStart - expectedRecordStart
                    }
                    // Store possible text annotations.
                    if (parsed.fields.length) {
                        if (recAnnotations) {
                            recAnnotations.fields.push(...parsed.fields)
                        } else {
                            recAnnotations = parsed
                        }
                    }
                    isAnnotation = true
                }
                const signal = signals[i]
                const recordStart = r*nSamples
                if (returnRaw) {
                    for (let index=0; index<nSamples; index++) {
                        signal[recordStart + index] = readSample(dataView, dataOffset + index*bytesPerSample)
                    }
                } else if (!isAnnotation) {
                    // Convert digital signal to physical signal. The annotation channel is left as zeros.
                    for (let index=0; index<nSamples; index++) {
                        const digital = readSample(dataView, dataOffset + index*bytesPerSample)
                        // The precomputed form of the spec's conversion, which is otherwise the
                        // digital value's position in the digital range scaled onto the
                        // physical one; see the EDF specification on converting samples.
                        signal[recordStart + index] = sigInfo.unitsPerBit*(digital + sigInfo.digitalOffset)*scale
                    }
                }
                dataOffset += nBytes
            }
            // Add parsed annotations.
            if (recAnnotations) {
                for (const anno of recAnnotations.fields) {
                    for (const entry of anno.entries) {
                        annotations.push(Object.assign({}, annotationProto, {
                            id: GenericAsset.CreateUniqueId(),
                            start: anno.startTime,
                            duration: Math.max(0, anno.duration),
                            label: entry,
                        }))
                    }
                }
            }
        }
        // Update output object.
        this._output = new EdfHeaderRecord(
            useHeaders,
            [],
            [],
            annotations,
            interruptions,
            this._dataFormat
        )
        return {
            events: annotations,
            interruptions: interruptions,
            signals: signals,
            timingConflict: timingConflict,
        }
    }

    /**
    * Decode EDF file header.
    * @param noSignals - Only parse the general part of the header and stop at signal data.
    * @returns EdfHeader ur null, if an error occurred.
    */
    decodeHeader (noSignals = false) {
        if (!this._inputBuffer) {
            Log.error('Cannot decode EDF/BDF header: an input buffer must be specified!', SCOPE)
            return null
        }
        const header = {
            dataFormat: '',
            dataRecordCount: 0,
            dataRecordDuration: 0,
            discontinuous: false,
            headerRecordBytes: 0,
            isPlus: false,
            localRecordingId: '',
            patientId: '',
            recordByteSize: 0,
            recordingDate: null as null | Date,
            reserved: '',
            signalCount: 0,
            signalInfo: [] as EdfSignalInfo[],
        } as EdfHeader
        let offset = 0
        let format = 'EDF'
        let sampleBytes = 2
        // Attempt to parse each consecutive field from the header.
        // Vital field parsing errors abort the process in addition to logging an error.
        // EDF field values are padded to standard length with empty spaces, so trim the results.
        Log.debug(`EDF header decoding started.`, SCOPE)
        const byteArray = new Uint8Array(this._inputBuffer)
        try {
            // 8 ASCII : version of this data format (0).
            const dataFormat = unpackString(byteArray, offset, offset + 8)
            if (dataFormat === null) {
                throw new Error(`Error when extracting string from buffer.`)
            }
            if (dataFormat.trim() === '0') {
                this._dataFormat = 'edf'
                header.dataFormat = 'edf'
            } else if (byteArray[offset] === 255 && dataFormat.substring(1).trim() === 'BIOSEMI') {
                this._dataFormat = 'bdf'
                header.dataFormat = 'bdf'
                format = 'BDF'
                sampleBytes = 3
            } else {
                throw new Error(`Unsupported data format ${dataFormat.trim()}.`)
            }
            Log.debug(`Data format is ${format}.`, SCOPE)
        } catch (e: unknown) {
            Log.error(`Failed to parse data format ${format} header field: ${(e as Error).message}.`, SCOPE, e as Error)
            return null
        }
        offset += 8
        try {
            // 80 ASCII : local patient identification.
            const patientId = unpackString(byteArray, offset, offset + 80)
            if (patientId === null) {
                throw new Error(`Error when extracting string from buffer.`)
            }
            header.patientId = patientId.trim()
            Log.debug(`Patient ID is ${header.patientId}.`, SCOPE)
        } catch (e: unknown) {
            Log.error(`Failed to parse patient ID ${format} header field: ${(e as Error).message}.`, SCOPE, e as Error)
        }
        offset += 80
        try {
            // 80 ASCII : local recording identification.
            const localRecordingId = unpackString(byteArray, offset, offset + 80)
            if (localRecordingId === null) {
                throw new Error(`Error when extracting string from buffer.`)
            }
            header.localRecordingId = localRecordingId.trim()
            Log.debug(`Local recording ID is ${header.localRecordingId}.`, SCOPE)
        } catch (e: unknown) {
            Log.error(
                `Failed to parse local recording ID ${format} header field: ${(e as Error).message}.`,
                SCOPE,
                e as Error
            )
        }
        offset += 80
        try {
            // 8 ASCII : startdate of recording (dd.mm.yy).
            const recStartDate = unpackString(byteArray, offset, offset + 8)?.trim()
            if (recStartDate === undefined) {
                throw Error(`Error when extracting date string from buffer.`)
            }
            if (!recStartDate.length) {
                throw Error(`Date value is empty.`)
            }
            offset += 8
            // 8 ASCII : starttime of recording (hh.mm.ss).
            const recStartTime = unpackString(byteArray, offset, offset + 8)?.trim()
            if (recStartTime === null) {
                throw Error(`Error when extracting time string from buffer.`)
            }
            if (!recStartTime?.length) {
                throw Error(`Time value is empty.`)
            }
            offset += 8
            const date = recStartDate.split('.')
            // 1985 breakpoint.
            if (parseInt(date[2]) >= 85) {
                date[2] = `19${date[2]}`
            } else {
                date[2] = `20${date[2]}`
            }
            const time = recStartTime.split('.')
            header.recordingDate = new Date(
                parseInt(date[2]),
                parseInt(date[1]) - 1,
                parseInt(date[0]),
                parseInt(time[0]),
                parseInt(time[1]),
                parseInt(time[2]),
                0
            )
            Log.debug(`Starting datetime is ${header.recordingDate.toDateString()}.`, SCOPE)
        } catch (e: unknown) {
            Log.error(
                `Failed to parse starting date/time ${format} header field: ${(e as Error).message}.`,
                SCOPE,
                e as Error
            )
            offset += 16
        }
        try {
            // 8 ASCII : number of bytes in header record.
            const hdrRecBytes = unpackString(byteArray, offset, offset + 8)?.trim()
            if (hdrRecBytes === undefined) {
                throw Error(`Error when extracting record size string from buffer.`)
            }
            if (!hdrRecBytes.length) {
                throw Error(`Record size field is empty.`)
            }
            header.headerRecordBytes = parseInt(hdrRecBytes)
            Log.debug(`Header record size is ${header.headerRecordBytes} bytes.`, SCOPE)
        } catch (e: unknown) {
            // Number of bytes can be calculated manually as well.
            Log.error(`Failed to parse ${format} header record size field: ${(e as Error).message}.`, SCOPE, e as Error)
        }
        offset += 8
        try {
            // 44 ASCII : reserved.
            const reserved = unpackString(byteArray, offset, offset + 44)
            if (reserved === null) {
                throw Error(`Error when extracting reserved string from buffer.`)
            }
            header.reserved = reserved.trim()
            if (header.reserved.toUpperCase().startsWith(`${format}+`)) {
                header.isPlus = true
                header.dataFormat += '+'
                format += '+'
                if (header.reserved.toUpperCase().substring(4, 5) === 'D') {
                    header.discontinuous = true
                    Log.debug(`File is using ${format} specification, discontinuous record.`, SCOPE)
                } else {
                    Log.debug(`File is using ${format} specification, continuous record.`, SCOPE)
                }
            }
        } catch (e: unknown) {
            Log.error(`Failed to parse reserved ${format} header field: ${(e as Error).message}.`, SCOPE, e as Error)
        }
        offset += 44
        try {
            // 8 ASCII : number of data records.
            // Note: Number of records can be -1 during recording, but currently only offline analysis is supported.
            const dataRecCount = unpackString(byteArray, offset, offset + 8)?.trim()
            if (dataRecCount === undefined) {
                throw Error(`Error when extracting data record count string from buffer.`)
            }
            if (!dataRecCount.length) {
                throw Error(`Data record count is empty.`)
            }
            header.dataRecordCount = parseInt(dataRecCount)
            if (!header.dataRecordCount) {
                throw Error(`Data record count is zero.`)
            }
            Log.debug(`${header.dataRecordCount} data records in file.`, SCOPE)
        } catch (e: unknown) {
            Log.error(
                `Failed to parse number of data records ${format} header field: ${(e as Error).message}.`,
                SCOPE,
                e as Error
            )
            return null
        }
        offset += 8
        try {
            // 8 ASCII : duration of a data record, in seconds.
            const dataRecDuration = unpackString(byteArray, offset, offset + 8)?.trim()
            if (dataRecDuration === undefined) {
                throw Error(`Error when extracting data record duration string from buffer.`)
            }
            if (!dataRecDuration.length) {
                throw Error(`Data record duration is empty.`)
            }
            header.dataRecordDuration = parseFloat(dataRecDuration)
            if (!header.dataRecordDuration) {
                throw Error(`Data record duration is zero.`)
            }
            Log.debug(`Data recordduration is ${header.dataRecordDuration} seconds.`, SCOPE)
        } catch (e: unknown) {
            Log.error(
                `Failed to parse duration of data record ${format} header field: ${(e as Error).message}.`,
                SCOPE,
                e as Error
            )
            return null
        }
        offset += 8
        try {
            // 4 ASCII : number of signals (ns) in data record.
            const signalCount = unpackString(byteArray, offset, offset + 4)?.trim()
            if (signalCount === undefined) {
                throw Error(`Error when extracting signal count string from buffer.`)
            }
            if (!signalCount.length) {
                throw Error(`Signal count value is empty.`)
            }
            header.signalCount = parseInt(signalCount)
            if (!header.signalCount) {
                Log.warn(`Number of signals in file is zero.`, SCOPE)
            } else {
                Log.debug(`${header.signalCount} signals in file.`, SCOPE)
            }
        } catch (e: unknown) {
            Log.error(
                `Failed to parse number of signals ${format} header field: ${(e as Error).message}.`,
                SCOPE,
                e as Error
            )
            return null
        }
        offset += 4
        // The per-signal block follows the fixed header, 256 bytes for each signal. A buffer that stops inside it
        // still parses: `unpackString` pads a read past the end with replacement characters, which go on to become
        // NaN sample counts and physical ranges — a header that looks decoded and describes nothing.
        const expectedBytes = 256 + header.signalCount*256
        if (!noSignals && byteArray.length < expectedBytes) {
            Log.error(
                `The ${format} header record needs ${expectedBytes} bytes for ${header.signalCount} signals, ` +
                `but only ${byteArray.length} were given.`,
            SCOPE)
            return null
        }
        // Stop here if signals are not needed.
        if (noSignals) {
            // Generate an "empty" output object from the header information.
            this._output = new EdfHeaderRecord(header, [], [], undefined, undefined, this._dataFormat)
            return header
        }
        /** Parse signal info fields. */
        const getAllSections = (sectionBytes: number) => {
            if (!this._inputBuffer) {
                return []
            }
            const allFields = []
            for (let i=0; i<header.signalCount; i++) {
                try {
                    const nextField = unpackString(
                                        byteArray,
                                        offset,
                                        offset + sectionBytes,
                                      )?.trim()
                    if (nextField === undefined) {
                        throw Error(`Error when extracting field string from buffer.`)
                    }
                    allFields.push(nextField)
                } catch (e: unknown) {
                    Log.error(
                        `Failed to parse signal info at index ${i} from ${format} header: ${(e as Error).message}.`,
                        SCOPE,
                        e as Error
                    )
                    return []
                }
                offset += sectionBytes
            }
            return allFields
        }
        const signalInfoArrays = {
            // ns * 16 ASCII : ns * label (e.g. EEG Fpz-Cz or Body temp).
            label: getAllSections(16),
            // ns * 80 ASCII : ns * transducer type (e.g. AgAgCl electrode).
            transducerType: getAllSections(80),
            // ns * 8 ASCII : ns * physical dimension (e.g. uV or degreeC).
            physicalUnit: getAllSections(8),
            // ns * 8 ASCII : ns * physical minimum (e.g. -500 or 34).
            physicalMinimum: getAllSections(8),
            // ns * 8 ASCII : ns * physical maximum (e.g. 500 or 40).
            physicalMaximum: getAllSections(8),
            // ns * 8 ASCII : ns * digital minimum (e.g. -2048).
            digitalMinimum: getAllSections(8),
            // ns * 8 ASCII : ns * digital maximum (e.g. 2047).
            digitalMaximum: getAllSections(8),
            // ns * 80 ASCII : ns * prefiltering (e.g. HP:0.1Hz LP:75Hz).
            prefiltering: getAllSections(80),
            // ns * 8 ASCII : ns * nr of samples in each data record.
            sampleCount: getAllSections(8),
            // ns * 32 ASCII : ns * reserved.
            reserved: getAllSections(32),
        }
        for (const [field, values] of Object.entries(signalInfoArrays)) {
            if (values.length !== header.signalCount) {
                // `getAllSections` gives back an empty array where a read threw, which is the one way a section
                // comes back short of the signal count.
                Log.error(
                    `Failed to parse the ${field} section of the ${format} header: expected ` +
                    `${header.signalCount} values, got ${values.length}.`,
                SCOPE)
                return null
            }
        }
        const signalInfo = [] as EdfSignalInfo[]
        const annotationLabel = `${header.dataFormat.substring(0, 3)} annotations`
        header.signalInfo = signalInfo
        for (let i=0; i<header.signalCount; i++) {
            const digMax = parseInt(signalInfoArrays.digitalMaximum[i])
            const digMin = parseInt(signalInfoArrays.digitalMinimum[i])
            const physMax = parseFloat(signalInfoArrays.physicalMaximum[i])
            const physMin = parseFloat(signalInfoArrays.physicalMinimum[i])
            const digitalRange = digMax - digMin
            if (!digitalRange || !Number.isFinite(digitalRange)) {
                // Without a digital range there is no digital-to-physical conversion: the division
                // below yields Infinity and every sample of the signal decodes as NaN.
                Log.error(
                    `Signal ${i} of the ${format} header declares a digital range of ` +
                    `${signalInfoArrays.digitalMinimum[i]} to ${signalInfoArrays.digitalMaximum[i]}, ` +
                    `which cannot be converted to physical values.`,
                SCOPE)
                return null
            }
            const unitsPerBit = (physMax - physMin)/digitalRange
            const samplingRate = parseInt(signalInfoArrays.sampleCount[i])/header.dataRecordDuration
            signalInfo.push(safeObjectFrom({
                digitalMaximum: digMax,
                digitalMinimum: digMin,
                digitalOffset: physMax/unitsPerBit - digMax,
                label: signalInfoArrays.label[i],
                physicalMaximum: physMax,
                physicalMinimum: physMin,
                physicalUnit: signalInfoArrays.physicalUnit[i],
                prefiltering: signalInfoArrays.prefiltering[i],
                reserved: signalInfoArrays.reserved[i],
                sampleCount: parseInt(signalInfoArrays.sampleCount[i]),
                samplingRate: signalInfoArrays.label[i].toLowerCase() === annotationLabel ? 0 : samplingRate,
                transducerType: signalInfoArrays.transducerType[i],
                unitsPerBit: unitsPerBit,
            }) as EdfSignalInfo)
            header.recordByteSize += (header.signalInfo[i].sampleCount || 0)*sampleBytes
            Log.debug([
                    `Signal [${i}]:`,
                    `Label: ${signalInfoArrays.label[i]},`,
                    `Sampling rate: ${samplingRate},`,
                    `Physical unit: ${signalInfoArrays.physicalUnit[i]}.`,
                ], SCOPE
            )
        }
        if (header.headerRecordBytes !== offset) {
            Log.warn(
                `Calculated data offset ${offset} does not match header record size ${header.headerRecordBytes}.`,
            SCOPE)
        }
        // Generate an "empty" output object from the header information.
        this._output = new EdfHeaderRecord(header, undefined, undefined, undefined, undefined, this._dataFormat)
        return header
    }

    /**
    * Set the buffer (most likey from a file) that contains some EDF data.
    * @param buffer - Buffer from the EDF file.
    * @param dataFormat - Buffer file type (assumed EDF, placeholder for possible BDF support in the future).
    */
    setInput (buffer: ArrayBuffer, dataFormat?: string) {
        this._output = null
        this._inputBuffer = buffer
        if (dataFormat) {
            this._dataFormat = dataFormat
        }
    }
}
