/**
 * self-hosted-v1.ts — MinerU 4.x self-hosted "V1 API" protocol adapter.
 *
 * Wire contract (see scripts/http_api_example.sh in opendatalab/MinerU):
 *   POST /v1/uploads                  create an upload session (deduplicated files are already completed)
 *   PUT  {upload_url}                 stream the raw bytes with the service-provided upload headers
 *   POST /v1/uploads/{id}/complete    finalize the upload and obtain the file id
 *   POST /v1/parse/jobs               submit one parse job covering every uploaded file
 *   GET  /v1/parse/jobs/{job_id}      poll job/file status and per-file output references
 *   GET  /v1/files/{file_id}/content  download a parse output (the result archive)
 *
 * A job requests the `zip` output format, which is the complete MinerU output package
 * (`markdown.md`, `middle_json.json`, `structured_content.json`, `model_output.json`,
 * `images/*`). Collection therefore reuses the shared bounded ZIP extractor and only
 * canonicalizes the two documents whose MinerU 4.x shape differs from the plugin's
 * canonical artifact shape (layout page list and structured content).
 *
 * API servers and Routers report errors as `{ "error": { type, code, message, param } }` and
 * per-file job errors with the same object; diagnostics lead with that code and keep it as the
 * failure's `providerCode`.
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { SelfHostedV1Uploader, resolveTransferUrl, transferHeaders } from './upload.js'
import { canonicalizingSink } from './canonical-artifacts.js'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'
import type { MinerUFileState, MinerUJobState } from '../../domain/job.js'
import type { MinerUFileId } from '../../domain/ids.js'
import { SELF_HOSTED_TIERS, type SelfHostedV1Config } from '../../config/model.js'
import type { ArtifactRef } from '../../domain/result.js'
import { isUrlSource, OPTIONAL_ARTIFACT_KINDS, type ArtifactKind, type CanonicalParseRequest, type PreparedSource, type PreparedSourceFile } from '../../domain/request.js'
import {
  MinerUError,
  type MinerUFailure,
  failure,
  sanitizeDiagnostic,
  toMinerUFailure,
} from '../../domain/errors.js'
import { assertSourcesUnchanged } from '../../source/prepared-source.js'
import {
  ProviderHttpClient,
  describeV1Error,
  extractErrorDetail,
  resolveProviderUrl,
  safeProviderCode,
} from '../http/http-client.js'
import { extractSafeZip } from '../http/safe-zip.js'
import {
  type MinerUProvider,
  type ProviderCapabilities,
  type ProviderCallContext,
  type ProviderCollectedFile,
  type ProviderCollection,
  type ProviderFileSnapshot,
  type ProviderJobRef,
  type ProviderJobSnapshot,
  type ProviderProbeResult,
  type ProviderSubmission,
  type ProviderSubmittedFile,
} from '../contract.js'
import {
  type ArtifactSink,
} from '../../storage/artifact-port.js'
import {
  type ProviderRetryOperation,
  executeWithRetry,
  isRetryableHttpStatus,
  parseRetryAfter,
  readBoundedResponseText,
} from '../http/retry.js'

/** MinerU 4 self-hosted wire protocol: 4.0.x Jobs API vs 4.1+ Tasks API. */
export type SelfHostedV1Protocol = 'jobs' | 'tasks'

/** The archive output format each protocol consumes; it carries every canonical artifact. */
const ARCHIVE_FORMAT: Readonly<Record<SelfHostedV1Protocol, string>> = { jobs: 'zip', tasks: 'default' }

/** Legacy alias kept for the Jobs path and tests. */
export const SELF_HOSTED_V1_ARCHIVE_FORMAT = ARCHIVE_FORMAT.jobs

/** Media types for the optional renderings MinerU 4 can export beside the archive. */
const RENDERING_MEDIA_TYPES: Readonly<Record<(typeof OPTIONAL_ARTIFACT_KINDS)[number], string>> = {
  html: 'text/html',
  latex: 'application/x-latex',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}

/** Attach renderings downloaded outside the archive to the file they belong to. */
function mergeArtifacts(
  collected: readonly ProviderCollectedFile[],
  fileId: MinerUFileId,
  extra: readonly ArtifactRef[],
): readonly ProviderCollectedFile[] {
  if (extra.length === 0) return collected
  return collected.map(file => file.fileId === fileId ? { ...file, artifacts: [...file.artifacts, ...extra] } : file)
}

export interface SelfHostedV1HealthResponse {
  readonly status?: string
  readonly version?: string
  readonly features?: {
    readonly task_output_formats?: readonly string[]
    readonly output_formats?: readonly string[]
    readonly sources?: readonly string[]
  }
}

/** Detects which wire protocol a deployment speaks from its health document. */
export function detectSelfHostedV1Protocol(health: SelfHostedV1HealthResponse): SelfHostedV1Protocol {
  // 4.1+ Tasks advertises `task_output_formats`; 4.0.x Jobs advertises `output_formats` only.
  return Array.isArray(health.features?.task_output_formats) ? 'tasks' : 'jobs'
}

export interface SelfHostedV1OutputFileRef {
  readonly file_id?: string
  readonly bytes?: number
}

export interface SelfHostedV1UploadAction {
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly expires_at?: number
}

/** One upstream file entry, shared by the 4.0.x Jobs and 4.1+ Tasks wire shapes. */
export interface SelfHostedV1JobFile {
  readonly file_id?: string | null
  readonly file_name?: string
  readonly name?: string
  readonly page_range?: string
  readonly status?: string
  readonly bytes?: number
  readonly upload?: SelfHostedV1UploadAction | null
  readonly result_url?: string | null
  readonly output_files?: Readonly<Record<string, SelfHostedV1OutputFileRef | null>> | null
  /** V1 error object, for example `engine_dead`, `parse_failed` or a Router's `upstream_job_lost`. */
  readonly error?: {
    readonly type?: string | null
    readonly code?: string | null
    readonly message?: string | null
    readonly param?: string | null
  } | null
}

export interface SelfHostedV1JobResponse {
  readonly job_id?: string
  readonly status?: string
  readonly files?: readonly SelfHostedV1JobFile[]
  readonly progress?: { readonly completed?: number; readonly failed?: number; readonly total?: number } | null
}

export interface SelfHostedV1TaskResponse {
  readonly task_id?: string
  readonly status?: string
  readonly files?: readonly SelfHostedV1JobFile[]
  readonly progress?: { readonly completed?: number; readonly failed?: number; readonly total?: number } | null
}

interface SelfHostedV1AdapterOptions {
  readonly client: ProviderHttpClient
  readonly baseUrl: URL
}

/** Upper bound for reading the error body of a failed result download. */
const DOWNLOAD_ERROR_BODY_BYTES = 2048

/**
 * Per-file failure carrying the upstream V1 error code and message. A job failed by a latched engine
 * (`engine_dead`) or lost by a Router worker (`upstream_job_lost`) is told apart from a document the
 * engine could not parse (`parse_failed`).
 */
function remoteFileFailure(jobFile: SelfHostedV1JobFile, fileId: MinerUFileId, credential: string | undefined): MinerUFailure {
  const secrets = [credential ?? '']
  const detail = describeV1Error(jobFile.error, 'Remote document extraction failed')
  const providerCode = safeProviderCode(detail?.code, secrets)
  return failure(
    'REMOTE_PARSE_FAILED',
    sanitizeDiagnostic(detail?.message ?? 'Remote document extraction failed', secrets),
    false,
    { provider: 'self-hosted-v1', fileId, ...(providerCode === undefined ? {} : { providerCode }) },
  )
}

function archiveInvalid(message: string, fileId?: MinerUFileId): MinerUError {
  return new MinerUError(failure('REMOTE_PARSE_FAILED', message, false, {
    provider: 'self-hosted-v1',
    ...(fileId === undefined ? {} : { fileId }),
  }))
}

/**
 * Maps a MinerU V1 job status to the plugin's aggregate job state.
 * `canceled` has no dedicated plugin state and is reported as a failed job.
 */
export function mapSelfHostedV1JobState(rawStatus: unknown): MinerUJobState {
  if (typeof rawStatus !== 'string') {
    throw new MinerUError(failure('REMOTE_PARSE_FAILED', 'Missing job status from MinerU server response', false, { provider: 'self-hosted-v1' }))
  }
  switch (rawStatus.toLowerCase()) {
    case 'waiting-file':
    case 'queued':
    case 'pending':
      return 'queued'
    case 'running':
    case 'processing':
      return 'processing'
    case 'completed':
      return 'completed'
    case 'partial':
      return 'partially-completed'
    case 'failed':
    case 'canceled':
    case 'cancelled':
      return 'failed'
    default:
      throw new MinerUError(failure('REMOTE_PARSE_FAILED', `Unknown remote job status: "${rawStatus}"`, false, { provider: 'self-hosted-v1' }))
  }
}

/** Best-effort job state used where an unrecognized status must not fail the whole snapshot. */
function optionalSelfHostedV1JobState(rawStatus: unknown): MinerUJobState | undefined {
  try {
    return mapSelfHostedV1JobState(rawStatus)
  } catch {
    return undefined
  }
}

/** Maps a MinerU V1 per-file status to the plugin's file state. */
export function mapSelfHostedV1FileState(rawStatus: unknown): MinerUFileState {
  if (typeof rawStatus !== 'string') {
    throw new MinerUError(failure('REMOTE_PARSE_FAILED', 'Missing file status from MinerU server response', false, { provider: 'self-hosted-v1' }))
  }
  switch (rawStatus.toLowerCase()) {
    case 'waiting-file':
    case 'queued':
    case 'pending':
      return 'queued'
    case 'running':
    case 'processing':
      return 'processing'
    case 'completed':
      return 'completed'
    case 'failed':
    case 'canceled':
    case 'cancelled':
      return 'failed'
    default:
      throw new MinerUError(failure('REMOTE_PARSE_FAILED', `Unknown remote file status: "${rawStatus}"`, false, { provider: 'self-hosted-v1' }))
  }
}

/** Upstream file display name: Tasks uses `file_name` first, Jobs echoes `name`. */
function jobFileName(file: SelfHostedV1JobFile): string | undefined {
  return typeof file.file_name === 'string' ? file.file_name
    : typeof file.name === 'string' ? file.name
    : undefined
}

/**
 * Matches a submitted file to its upstream job entry. The V1 API echoes job files in
 * submission order, so the positional entry wins when its name agrees; otherwise a
 * unique name match is used.
 */
export function matchV1JobFile(
  jobFiles: readonly SelfHostedV1JobFile[],
  file: ProviderSubmittedFile,
  index: number,
): SelfHostedV1JobFile | undefined {
  const positional = jobFiles[index]
  if (positional !== undefined && (jobFileName(positional) === undefined || jobFileName(positional) === file.name)) {
    return positional
  }
  const named = jobFiles.filter(candidate => jobFileName(candidate) === file.name)
  return named.length === 1 ? named[0] : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Positive shape check for the MinerU 4.x health document. The V1 schema always carries a
 * `version` and never the legacy `protocol_version`/queue counters, so a generic proxy or an
 * earlier self-hosted server answering 200 with some other JSON object is not mistaken for V1.
 */
export function isSelfHostedV1Health(value: unknown): value is SelfHostedV1HealthResponse {
  const health = asRecord(value)
  if (health === undefined) return false
  if (typeof health.version !== 'string' || health.version.trim() === '') return false
  if (health.protocol_version !== undefined || health.queued_tasks !== undefined) return false
  const status = health.status
  return status === undefined || status === 'ok' || status === 'healthy' || status === 'unhealthy'
}

export class SelfHostedV1Provider implements MinerUProvider {
  readonly id = 'self-hosted-v1' as const
  readonly config: SelfHostedV1Config
  readonly capabilities: ProviderCapabilities = {
    models: ['pipeline'], parseMethods: ['auto', 'txt', 'ocr'], supportsOcr: true,
    supportsLanguage: false, supportsFormula: false, supportsTable: false,
    supportsPageRanges: true,
    supportsUrlSource: true,
    supportedArtifacts: ['markdown', 'layout', 'model-output', 'content-list', 'images', ...OPTIONAL_ARTIFACT_KINDS],
    maxFilesPerSubmission: 10,
  }
  private readonly options: SelfHostedV1AdapterOptions
  private readonly uploader: SelfHostedV1Uploader

  constructor(config: SelfHostedV1Config) {
    this.config = config
    const baseUrl = new URL(config.baseURL)
    this.options = { baseUrl,
      client: new ProviderHttpClient({ baseURL: baseUrl, provider: this.id }) }
    this.uploader = new SelfHostedV1Uploader(baseUrl, this.options.client)
  }

  compatibilityKey(_request: CanonicalParseRequest): string {
    const { origin, pathname } = this.options.baseUrl
    const hash = createHash('sha256').update(JSON.stringify({
      originAndPath: origin + pathname.replace(/\/+$/, ''),
      configuredVersion: this.config.configuredVersion ?? 'v1',
      tier: this.config.tier ?? null,
    }), 'utf8').digest('hex').slice(0, 24)
    return 'self-hosted-v1:' + hash
  }

  async probe(context: ProviderCallContext): Promise<ProviderProbeResult> {
    try {
      return await this.probeHealth(context, await this.health(context))
    } catch (error) {
      if (context.signal.aborted) throw new MinerUError(failure('CANCELLED', 'Probe operation was cancelled', true))
      const reason = toMinerUFailure(error)
      return { available: false, provider: this.id, protocolVersion: 'v1',
        authentication: reason.code === 'AUTHENTICATION_FAILED' ? 'invalid' : context.credential ? 'unknown' : 'not-configured',
        diagnostics: sanitizeDiagnostic(reason.message, [context.credential ?? '']) }
    }
  }

  /** Cheap protocol probe: answers whether the configured endpoint speaks the V1 API. */
  async health(context: ProviderCallContext): Promise<SelfHostedV1HealthResponse> {
    const health = await this.requestJson<unknown>(
      'GET',
      '/v1/health',
      undefined,
      {},
      context,
      [200],
      { operation: 'probe', retry: true },
    )
    if (!isSelfHostedV1Health(health)) {
      throw new MinerUError(failure('REMOTE_PARSE_FAILED', 'Endpoint did not answer the MinerU 4.x V1 health document', false, { provider: 'self-hosted-v1' }))
    }
    return health
  }

  private async discoverDeployment(context: ProviderCallContext, health: SelfHostedV1HealthResponse) {
    const protocol = detectSelfHostedV1Protocol(health)
    const response = await this.requestJson<{ readonly data?: readonly { readonly id?: unknown }[] }>(
      'GET', '/v1/tiers', undefined, {}, context, [200], { operation: 'probe', retry: true },
    )
    if (!Array.isArray(response?.data)) throw new MinerUError(failure('REMOTE_PARSE_FAILED', 'Invalid V1 tiers response', false, { provider: this.id }))
    const availableTiers = [...new Set(response.data.map(item => item?.id).filter((id): id is string => typeof id === 'string' && (SELF_HOSTED_TIERS as readonly string[]).includes(id)))]
    const outputFormats = protocol === 'tasks'
      ? (Array.isArray(health.features?.task_output_formats)
        ? [...new Set(health.features.task_output_formats.filter(value => ['default', 'docx', 'html', 'latex'].includes(value)))] : [])
      : (Array.isArray(health.features?.output_formats)
        ? [...new Set(health.features.output_formats.filter(value => ['markdown', 'middle_json', 'structured_content', 'zip'].includes(value)))] : [])
    const sourceTypes = protocol === 'tasks'
      ? (Array.isArray(health.features?.sources)
        ? [...new Set(health.features.sources.filter(value => ['upload', 'url'].includes(value)))] : [])
      : (Array.isArray(health.features?.sources)
        ? [...new Set(health.features.sources.filter(value => ['file_id', 'url', 'inline'].includes(value)))] : [])
    return { protocol, availableTiers, outputFormats, sourceTypes }
  }

  private deploymentIssue(
    protocol: SelfHostedV1Protocol,
    deployment: { availableTiers: readonly string[]; outputFormats: readonly string[]; sourceTypes: readonly string[] },
  ): string | undefined {
    const archive = ARCHIVE_FORMAT[protocol]
    const requiredSource = protocol === 'tasks' ? 'upload' : 'file_id'
    if (!deployment.outputFormats.includes(archive)) return `This V1 deployment does not advertise the required ${archive} output`
    if (!deployment.sourceTypes.includes(requiredSource)) return `This V1 deployment does not advertise ${requiredSource} sources`
    if (deployment.availableTiers.length === 0) return 'This V1 deployment advertises no supported parse tiers'
    if (this.config.tier !== undefined && !deployment.availableTiers.includes(this.config.tier)) return 'The configured V1 tier is not available on this deployment'
    return undefined
  }

  private async probeHealth(context: ProviderCallContext, health: SelfHostedV1HealthResponse): Promise<ProviderProbeResult> {
    const { protocol, ...deployment } = await this.discoverDeployment(context, health)
    const healthy = health.status === undefined || health.status === 'ok' || health.status === 'healthy'
    const diagnostics = healthy ? this.deploymentIssue(protocol, deployment) : 'Server reported unhealthy status'
    return {
      available: healthy && diagnostics === undefined, provider: this.id, protocolVersion: 'v1',
      authentication: context.credential?.trim() ? 'valid' : 'not-configured',
      ...(typeof health.version === 'string' ? { serverVersion: health.version } : {}),
      ...deployment, ...(diagnostics === undefined ? {} : { diagnostics }),
    }
  }

  async submit(
    request: CanonicalParseRequest,
    sources: readonly PreparedSource[],
    context: ProviderCallContext,
  ): Promise<ProviderSubmission> {
    context.signal.throwIfAborted()
    if (sources.length !== request.files.length) {
      throw new MinerUError(failure('INVALID_REQUEST', 'Prepared source files count does not match request files count'))
    }
    await assertSourcesUnchanged(sources, context.signal)
    const health = await this.health(context)
    const protocol = detectSelfHostedV1Protocol(health)
    if (health.status !== undefined && health.status !== 'ok' && health.status !== 'healthy') {
      throw new MinerUError(failure('PROVIDER_UNAVAILABLE', 'V1 server reported unhealthy status', true, { provider: this.id }))
    }
    const deployment = await this.discoverDeployment(context, health)
    const issue = this.deploymentIssue(protocol, deployment)
    if (issue !== undefined) throw new MinerUError(failure('UNSUPPORTED_OPTION', issue, false, { provider: this.id }))

    return protocol === 'tasks'
      ? await this.submitTasks(request, sources, context)
      : await this.submitJobs(request, sources, context, deployment)
  }

  /** 4.0.x Jobs API submission: allocate upload sessions, then POST /v1/parse/jobs. */
  private async submitJobs(
    request: CanonicalParseRequest,
    sources: readonly PreparedSource[],
    context: ProviderCallContext,
    deployment: { readonly sourceTypes: readonly string[] },
  ): Promise<ProviderSubmission> {
    const upstreamFileIds: (string | undefined)[] = []
    for (let index = 0; index < sources.length; index++) {
      context.signal.throwIfAborted()
      const source = sources[index]!
      if (isUrlSource(source)) {
        if (deployment.sourceTypes.includes('url') === false) {
          throw new MinerUError(failure('UNSUPPORTED_OPTION', 'This V1 deployment does not accept URL sources', false, { provider: this.id }))
        }
        upstreamFileIds.push(undefined)
        continue
      }
      upstreamFileIds.push(await this.uploader.uploadSource(source, context))
    }

    const pageRange = request.semantics.pages?.trim()
    const tier = this.config.tier
    const extras = await this.requestedRenderings(request, context)
    const payload = {
      files: upstreamFileIds.map((fileId, index) => {
        const source = sources[index]!
        return {
          source: fileId === undefined && isUrlSource(source)
            ? { type: 'url', url: source.url }
            : { type: 'file_id', file_id: String(fileId ?? '') },
          ...(pageRange === undefined || pageRange === '' ? {} : { page_range: pageRange }),
        }
      }),
      ...(tier === undefined ? {} : { tier }),
      ocr_mode: request.semantics.parseMethod,
      output_formats: [SELF_HOSTED_V1_ARCHIVE_FORMAT, ...extras],
    }

    const job = await this.requestJson<SelfHostedV1JobResponse>(
      'POST',
      '/v1/parse/jobs',
      JSON.stringify(payload),
      { 'content-type': 'application/json' },
      context,
      [200, 202],
      { operation: 'submit', retry: false },
    )
    const jobId = job?.job_id
    if (typeof jobId !== 'string' || jobId.trim() === '') {
      throw new MinerUError(failure('REMOTE_PARSE_FAILED', 'MinerU server did not return a valid job_id', false, { provider: 'self-hosted-v1' }))
    }

    const submittedFiles: ProviderSubmittedFile[] = request.files.map(file => ({
      dataId: `data_${file.fileId}`,
      fileId: file.fileId,
      name: file.name,
    }))
    const ref: ProviderJobRef = { provider: 'self-hosted-v1', protocol: 'jobs', taskId: jobId, files: submittedFiles }

    const snapshot = this.snapshotFromJob(ref, job, context)
    return { ref, state: snapshot.state, files: snapshot.files }
  }

  /** 4.1+ Tasks API submission: POST /v1/tasks with an inline byte manifest, then PUT waiting files. */
  private async submitTasks(
    request: CanonicalParseRequest,
    sources: readonly PreparedSource[],
    context: ProviderCallContext,
  ): Promise<ProviderSubmission> {
    for (const source of sources) {
      if (isUrlSource(source)) {
        throw new MinerUError(failure('UNSUPPORTED_OPTION', 'The 4.1+ Tasks API does not accept URL sources; provide local files', false, { provider: this.id }))
      }
    }
    const files = sources as readonly PreparedSourceFile[]
    const pageRange = request.semantics.pages?.trim()
    const tier = this.config.tier
    const payload = {
      files: files.map(source => ({
        file_name: source.name,
        bytes: source.bytes,
        sha256sum: source.sha256,
        ...(pageRange === undefined || pageRange === '' ? {} : { page_range: pageRange }),
      })),
      ...(tier === undefined ? {} : { tier }),
      ocr_mode: request.semantics.parseMethod,
      output_formats: [ARCHIVE_FORMAT.tasks],
    }

    const created = await this.requestJson<SelfHostedV1TaskResponse>(
      'POST',
      '/v1/tasks',
      JSON.stringify(payload),
      { 'content-type': 'application/json' },
      context,
      [202],
      { operation: 'submit', retry: false },
    )
    const taskId = created?.task_id
    if (typeof taskId !== 'string' || taskId.trim() === '') {
      throw new MinerUError(failure('REMOTE_PARSE_FAILED', 'MinerU server did not return a valid task_id', false, { provider: 'self-hosted-v1' }))
    }

    const createdFiles = Array.isArray(created.files) ? created.files : []
    const submittedFiles: ProviderSubmittedFile[] = []
    let uploaded = false
    for (let index = 0; index < files.length; index++) {
      context.signal.throwIfAborted()
      const source = files[index]!
      const createdFile = createdFiles[index]
      const upstreamId = createdFile?.file_id
      if (typeof upstreamId !== 'string' || upstreamId.trim() === '') {
        throw new MinerUError(failure('REMOTE_PARSE_FAILED', `MinerU server did not return a file id for "${source.name}"`, false, { provider: 'self-hosted-v1', fileId: source.fileId }))
      }
      submittedFiles.push({ dataId: upstreamId, fileId: source.fileId, name: source.name })
      if (createdFile?.status === 'waiting-file' && createdFile.upload && typeof createdFile.upload.url === 'string' && createdFile.upload.url.trim() !== '') {
        await this.uploader.putTaskUpload(createdFile.upload.url, createdFile.upload.headers ?? {}, source, context)
        uploaded = true
      }
    }

    const ref: ProviderJobRef = { provider: 'self-hosted-v1', protocol: 'tasks', taskId, files: submittedFiles }
    const task = uploaded ? await this.getTask(taskId, context, 'inspect') : created
    const snapshot = this.snapshotFromJob(ref, task, context)
    return { ref, state: snapshot.state, files: snapshot.files }
  }

  private async getTask(
    taskId: string,
    context: ProviderCallContext,
    operation: ProviderRetryOperation,
  ): Promise<SelfHostedV1TaskResponse> {
    return await this.requestJson<SelfHostedV1TaskResponse>(
      'GET',
      `/v1/tasks/${encodeURIComponent(taskId)}`,
      undefined,
      {},
      context,
      [200],
      { operation, retry: true },
    )
  }

  async inspect(ref: ProviderJobRef, context: ProviderCallContext): Promise<ProviderJobSnapshot> {
    context.signal.throwIfAborted()
    if (ref.provider !== 'self-hosted-v1') {
      throw new MinerUError(failure('INVALID_REQUEST', `Unsupported provider ref for the self-hosted V1 API adapter`))
    }
    const task = ref.protocol === 'tasks'
      ? await this.getTask(ref.taskId, context, 'inspect')
      : await this.requestJson<SelfHostedV1JobResponse>(
          'GET',
          `/v1/parse/jobs/${encodeURIComponent(ref.taskId)}`,
          undefined,
          {},
          context,
          [200],
          { operation: 'inspect', retry: true },
        )
    return this.snapshotFromJob(ref, task, context)
  }

  async collect(
    ref: ProviderJobRef,
    request: CanonicalParseRequest,
    sink: ArtifactSink,
    context: ProviderCallContext,
  ): Promise<ProviderCollection> {
    context.signal.throwIfAborted()
    if (ref.provider !== 'self-hosted-v1') {
      throw new MinerUError(failure('INVALID_REQUEST', `Unsupported provider ref for the self-hosted V1 API adapter`))
    }

    const job = ref.protocol === 'tasks'
      ? await this.getTask(ref.taskId, context, 'collect')
      : await this.requestJson<SelfHostedV1JobResponse>(
          'GET',
          `/v1/parse/jobs/${encodeURIComponent(ref.taskId)}`,
          undefined,
          {},
          context,
          [200],
          { operation: 'collect', retry: true },
        )
    const jobFiles = Array.isArray(job?.files) ? job.files : []
    const collectedFiles: ProviderCollectedFile[] = []

    for (let index = 0; index < ref.files.length; index++) {
      context.signal.throwIfAborted()
      const file = ref.files[index]!
      const jobFile = matchV1JobFile(jobFiles, file, index)
      if (jobFile === undefined) {
        throw new MinerUError(failure('RESULT_NOT_READY', `Result for file "${file.name}" is not ready`, true, {
          provider: 'self-hosted-v1',
          fileId: file.fileId,
        }))
      }

      const fileState = mapSelfHostedV1FileState(jobFile.status)
      if (fileState === 'failed') {
        collectedFiles.push({
          fileId: file.fileId,
          name: file.name,
          artifacts: [],
          failure: remoteFileFailure(jobFile, file.fileId, context.credential),
        })
        continue
      }
      if (fileState !== 'completed') {
        throw new MinerUError(failure('RESULT_NOT_READY', `Result for file "${file.name}" is not ready (state: ${String(jobFile.status)})`, true, {
          provider: 'self-hosted-v1',
          fileId: file.fileId,
        }))
      }

      let temporary: { path: string }
      if (ref.protocol === 'tasks') {
        const resultUrl = jobFile.result_url
        if (typeof resultUrl !== 'string' || resultUrl.trim() === '') {
          throw archiveInvalid(`Completed file "${file.name}" has no result URL`, file.fileId)
        }
        temporary = await this.downloadTaskArchive(resultUrl, file.fileId, sink, context, index)
      } else {
        const archive = jobFile.output_files?.[SELF_HOSTED_V1_ARCHIVE_FORMAT]
        const archiveFileId = archive?.file_id
        if (typeof archiveFileId !== 'string' || archiveFileId.trim() === '') {
          throw archiveInvalid(`Completed file "${file.name}" has no ${SELF_HOSTED_V1_ARCHIVE_FORMAT} output`, file.fileId)
        }
        temporary = await this.downloadResultArchive(archiveFileId, sink, context, index)
      }
      const extracted = await extractSafeZip({
        zipPath: temporary.path,
        sink: canonicalizingSink(sink),
        files: [{ fileId: file.fileId, dataId: file.dataId, name: file.name }],
        requiredArtifacts: request.requiredArtifacts,
        limits: context.limits,
        signal: context.signal,
      })
      const extraArtifacts = ref.protocol === 'jobs'
        ? await this.collectRenderings(request, jobFile, file.fileId, sink, context, index)
        : []
      collectedFiles.push(...mergeArtifacts(extracted, file.fileId, extraArtifacts))
    }

    return { files: collectedFiles }
  }

  private snapshotFromJob(
    ref: Extract<ProviderJobRef, { readonly provider: 'self-hosted-v1' }>,
    job: { readonly status?: string; readonly files?: readonly SelfHostedV1JobFile[] },
    context: ProviderCallContext,
  ): { state: MinerUJobState; files: readonly ProviderFileSnapshot[] } {
    const jobFiles = Array.isArray(job?.files) ? job.files : []

    // Some responses (for example a canceled job) omit the per-file list; fall back to the
    // job status for every submitted file.
    if (jobFiles.length === 0) {
      const state = mapSelfHostedV1JobState(job?.status)
      const fileState: MinerUFileState = state === 'queued' || state === 'processing' ? state : 'failed'
      return {
        state,
        files: ref.files.map(file => ({
          fileId: file.fileId,
          state: fileState,
          rawState: typeof job?.status === 'string' ? job.status : undefined,
          ...(fileState === 'failed'
            ? { failure: failure('REMOTE_PARSE_FAILED', 'Remote parse job did not complete', false, { provider: 'self-hosted-v1', fileId: file.fileId }) }
            : {}),
        })),
      }
    }

    const snapshots: ProviderFileSnapshot[] = []
    let hasNonTerminal = false
    let everyQueued = true
    let allCompleted = true
    let allFailed = true
    // A terminal job that never lists a submitted file will never list it later, so the
    // file is reported as failed instead of being polled until the caller's timeout.
    const terminalJob = optionalSelfHostedV1JobState(job?.status)
    const jobFinished = terminalJob === 'completed' || terminalJob === 'failed' || terminalJob === 'partially-completed'

    for (let index = 0; index < ref.files.length; index++) {
      const file = ref.files[index]!
      const jobFile = matchV1JobFile(jobFiles, file, index)
      if (jobFile === undefined) {
        const missingState: MinerUFileState = jobFinished ? 'failed' : 'processing'
        snapshots.push({
          fileId: file.fileId,
          state: missingState,
          rawState: 'pending',
          ...(missingState === 'failed'
            ? { failure: failure('REMOTE_PARSE_FAILED', 'Remote parse job finished without a result for this file', false, { provider: 'self-hosted-v1', fileId: file.fileId }) }
            : {}),
        })
        if (missingState === 'processing') hasNonTerminal = true
        everyQueued = false
        allCompleted = false
        if (missingState !== 'failed') allFailed = false
        continue
      }

      const fileState = mapSelfHostedV1FileState(jobFile.status)
      snapshots.push({
        fileId: file.fileId,
        state: fileState,
        rawState: typeof jobFile.status === 'string' ? jobFile.status : undefined,
        ...(fileState === 'failed' ? { failure: remoteFileFailure(jobFile, file.fileId, context.credential) } : {}),
      })

      if (fileState !== 'completed' && fileState !== 'failed') hasNonTerminal = true
      if (fileState !== 'queued') everyQueued = false
      if (fileState !== 'completed') allCompleted = false
      if (fileState !== 'failed') allFailed = false
    }

    let state: MinerUJobState
    if (hasNonTerminal) state = everyQueued ? 'queued' : 'processing'
    else if (allCompleted) state = 'completed'
    else if (allFailed) state = 'failed'
    else state = 'partially-completed'

    return { state, files: snapshots }
  }

  /** Downloads the result archive of a completed file into a bounded staging temporary file. */
  /**
   * Optionally requested renderings this request asks for, validated against the
   * deployment's advertised output formats: silently dropping a requested export
   * would publish a result that does not match its request.
   */
  private async requestedRenderings(
    request: CanonicalParseRequest,
    context: ProviderCallContext,
  ): Promise<readonly ArtifactKind[]> {
    const extras = OPTIONAL_ARTIFACT_KINDS.filter(kind => request.requiredArtifacts.includes(kind))
    if (extras.length === 0) return []
    const deployment = await this.discoverDeployment(context, await this.health(context))
    const missing = extras.filter(kind => !deployment.outputFormats.includes(kind))
    if (missing.length > 0) {
      throw new MinerUError(failure(
        'UNSUPPORTED_OPTION',
        `This V1 deployment does not export ${missing.join(', ')} (advertised: ${deployment.outputFormats.join(', ') || 'none'})`,
        false,
        { provider: this.id },
      ))
    }
    return extras
  }

  /** Download each requested rendering and store it under its canonical artifact kind. */
  private async collectRenderings(
    request: CanonicalParseRequest,
    jobFile: SelfHostedV1JobFile,
    fileId: MinerUFileId,
    sink: ArtifactSink,
    context: ProviderCallContext,
    index: number,
  ): Promise<ArtifactRef[]> {
    const extras = OPTIONAL_ARTIFACT_KINDS.filter(kind => request.requiredArtifacts.includes(kind))
    if (extras.length === 0) return []
    const artifacts: ArtifactRef[] = []
    for (const kind of extras) {
      context.signal.throwIfAborted()
      const reference = jobFile.output_files?.[kind]
      const renderingId = reference?.file_id
      if (typeof renderingId !== 'string' || renderingId.trim() === '') {
        throw archiveInvalid(`Completed file "${jobFile.name ?? String(fileId)}" has no ${kind} output`, fileId)
      }
      const temporary = await this.downloadResultArchive(renderingId, sink, context, index)
      try {
        artifacts.push(await sink.writeArtifact(fileId, kind, createReadStream(temporary.path), {
          mediaType: RENDERING_MEDIA_TYPES[kind],
        }))
      } finally {
        await rm(temporary.path, { force: true })
      }
    }
    return artifacts
  }

  /** Jobs API download: GET /v1/files/{file_id}/content into staging. */
  private async downloadResultArchive(
    fileId: string,
    sink: ArtifactSink,
    context: ProviderCallContext,
    index: number,
  ): Promise<{ path: string }> {
    const url = resolveProviderUrl(this.options.baseUrl, `/v1/files/${encodeURIComponent(fileId)}/content`)
    const headers: Record<string, string> = {}
    if (typeof context.credential === 'string' && context.credential.trim() !== '') {
      headers['authorization'] = `Bearer ${context.credential}`
    }
    return await this.downloadArchiveFrom(url, headers, sink, context, index, fileId)
  }

  /** Tasks API download: GET files[].result_url into staging. */
  private async downloadTaskArchive(
    resultUrl: string,
    fileId: string,
    sink: ArtifactSink,
    context: ProviderCallContext,
    index: number,
  ): Promise<{ path: string }> {
    const url = resolveTransferUrl(resultUrl, this.options.baseUrl, 'download')
    const headers = transferHeaders(undefined, url, this.options.baseUrl, context.credential, 'download')
    return await this.downloadArchiveFrom(url, headers, sink, context, index, fileId)
  }

  private async downloadArchiveFrom(
    url: string | URL,
    headers: Record<string, string>,
    sink: ArtifactSink,
    context: ProviderCallContext,
    index: number,
    stagingKey: string,
  ): Promise<{ path: string }> {
    return await executeWithRetry({
      provider: 'self-hosted-v1',
      operation: 'result-download',
      signal: context.signal,
      retryOptions: context.retry,
      fn: async () => {
        context.signal.throwIfAborted()

        const controller = new AbortController()
        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          controller.abort(new DOMException(`Download timed out after ${String(context.timeoutMs)}ms`, 'TimeoutError'))
        }, context.timeoutMs)
        const onParentAbort = (): void => { controller.abort(context.signal.reason) }
        context.signal.addEventListener('abort', onParentAbort, { once: true })

        try {
          let response: Response
          try {
            response = await fetch(url, { method: 'GET', headers, signal: controller.signal, redirect: 'error' })
          } catch (error: unknown) {
            if (context.signal.aborted) throw new MinerUError(failure('CANCELLED', 'Download was cancelled', true))
            if (timedOut) {
              const timeoutError = new MinerUError(failure('RESULT_DOWNLOAD_FAILED', `Result download timed out after ${String(context.timeoutMs)}ms`, true, { provider: 'self-hosted-v1' }), { http: { status: 408 } })
              throw timeoutError
            }
            const message = error instanceof Error ? error.message : String(error)
            throw new MinerUError(failure('RESULT_DOWNLOAD_FAILED', `Failed to download result archive: ${message}`, true, { provider: 'self-hosted-v1' }))
          }

          if (response.status !== 200) {
            let errorBody = ''
            try {
              errorBody = await readBoundedResponseText(response, DOWNLOAD_ERROR_BODY_BYTES, controller.signal)
            } catch {
              if (response.body) { try { await response.body.cancel() } catch {} }
            }
            // An output removed by server-side retention answers `file_not_found`; keep that code.
            const secrets = [context.credential ?? '']
            const detail = extractErrorDetail(errorBody, 'self-hosted-v1')
            const providerCode = safeProviderCode(detail.code, secrets)
            const error = new MinerUError(
              failure(
                'RESULT_DOWNLOAD_FAILED',
                `Failed to download result archive, HTTP status ${String(response.status)}${detail.message ? `: ${sanitizeDiagnostic(detail.message, secrets)}` : ''}`,
                isRetryableHttpStatus(response.status),
                { provider: 'self-hosted-v1', ...(providerCode === undefined ? {} : { providerCode }) },
              ),
              { http: { status: response.status, retryAfterMs: parseRetryAfter(response.headers.get('retry-after')) } },
            )
            throw error
          }
          const body = response.body
          if (body === null) {
            throw new MinerUError(failure('RESULT_DOWNLOAD_FAILED', 'Result archive response body is empty', false, { provider: 'self-hosted-v1' }))
          }

          const nodeStream = Readable.fromWeb(body as NodeWebReadableStream<Uint8Array>)
          // An accepted response whose body then breaks is a transport failure and stays
          // retryable; failures raised by staging itself (byte limits, local writes) are not.
          let bodyFailed = false
          const onBodyError = (): void => { bodyFailed = true }
          nodeStream.once('error', onBodyError)
          try {
            // The submitted-file index keeps two files that resolve to the same archive id
            // from colliding on one staging temporary name.
            return await sink.writeTemporary(
              `mineru_v1_${String(index)}_${stagingKey.replace(/[^A-Za-z0-9._-]/g, '_')}.zip`,
              nodeStream,
              context.limits.maxZipDownloadBytes,
            )
          } catch (error) {
            nodeStream.destroy()
            if (context.signal.aborted) {
              throw new MinerUError(failure('CANCELLED', 'Download was cancelled', true))
            }
            if (error instanceof MinerUError) throw error
            const message = error instanceof Error ? error.message : String(error)
            if (bodyFailed) {
              const interrupted = new MinerUError(failure(
                'RESULT_DOWNLOAD_FAILED',
                `Result archive transfer was interrupted after HTTP 200: ${message}`,
                true,
                { provider: 'self-hosted-v1' },
              ), { http: timedOut ? { status: 408 } : undefined })
              throw interrupted
            }
            throw new MinerUError(failure(
              'RESULT_DOWNLOAD_FAILED',
              `Failed to stage the downloaded result archive: ${message}`,
              false,
              { provider: 'self-hosted-v1' },
            ))
          } finally {
            nodeStream.removeListener('error', onBodyError)
          }
        } finally {
          clearTimeout(timer)
          context.signal.removeEventListener('abort', onParentAbort)
        }
      },
    })
  }

  private async requestJson<T>(
    method: string,
    path: string,
    body: BodyInit | undefined,
    headers: Record<string, string>,
    context: ProviderCallContext,
    acceptedStatuses: readonly number[] = [200],
    options?: { operation?: ProviderRetryOperation; retry?: boolean },
  ): Promise<T> {
    return await this.options.client.requestJson<T>({
      method,
      path,
      ...(body === undefined ? {} : { body }),
      headers,
      context,
      acceptedStatuses,
      operation: options?.operation,
      retry: options?.retry,
    })
  }
}
