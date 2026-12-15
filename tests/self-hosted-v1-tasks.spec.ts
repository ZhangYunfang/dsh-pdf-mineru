import { describe, it, expect } from 'vitest'
import type { ServerResponse } from 'node:http'
import { asProviderConfigId } from '../src/domain/ids.js'
import { detectSelfHostedV1Protocol, SelfHostedV1Provider } from '../src/providers/self-hosted-v1/index.js'
import type { SelfHostedV1Config } from '../src/config/model.js'
import { callContext, canonicalRequest, preparedSource } from './support/provider-context.js'
import { fakeUpstream, type RecordedRequest } from './support/http-fake.js'

/** MinerU 4.4.6 health document (Tasks API, per the 4.4.6 wheel). */
const TASKS_HEALTH = {
  status: 'ok', version: '4.4.6',
  features: { task_output_formats: ['default', 'docx', 'html', 'latex'], sources: ['upload', 'url'] },
}
/** MinerU 4.0.12 health document (Jobs API). */
const JOBS_HEALTH = {
  status: 'ok', version: '4.0.12',
  features: { output_formats: ['markdown', 'middle_json', 'structured_content', 'zip'], sources: ['file_id', 'url', 'inline'] },
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

function tasks(config: Partial<SelfHostedV1Config> & { baseURL: string }): SelfHostedV1Provider {
  return new SelfHostedV1Provider({
    id: asProviderConfigId('mp_self_hosted'), type: 'self-hosted-v1', ocrMode: 'auto', tier: 'standard', allowInsecureHttp: true, ...config,
  })
}

describe('detectSelfHostedV1Protocol', () => {
  it('detects 4.1+ Tasks from task_output_formats', () => {
    expect(detectSelfHostedV1Protocol(TASKS_HEALTH)).toBe('tasks')
  })
  it('detects 4.0.x Jobs from output_formats only', () => {
    expect(detectSelfHostedV1Protocol(JOBS_HEALTH)).toBe('jobs')
  })
  it('defaults to jobs when features are absent', () => {
    expect(detectSelfHostedV1Protocol({ status: 'ok', version: '4.0.0' })).toBe('jobs')
  })
})

describe('SelfHostedV1Provider Tasks API', () => {
  it('probes available and submits via POST /v1/tasks + PUT upload.url', async () => {
    const requests: RecordedRequest[] = []
    const upstream = await fakeUpstream({
      '*': (request, res) => {
        requests.push(request)
        if (request.method === 'GET' && request.url === '/v1/health') return json(res, 200, TASKS_HEALTH)
        if (request.method === 'GET' && request.url === '/v1/tiers') return json(res, 200, { data: [{ id: 'standard' }, { id: 'flash' }] })
        if (request.method === 'POST' && request.url === '/v1/tasks') {
          return json(res, 202, {
            task_id: 'task_1', status: 'waiting-file',
            files: [{ file_id: 'file-1', file_name: 'doc.pdf', status: 'waiting-file', upload: { url: '/upload/file-1', headers: {} } }],
          })
        }
        if (request.method === 'GET' && request.url === '/v1/tasks/task_1') {
          return json(res, 200, { task_id: 'task_1', status: 'running', files: [{ file_id: 'file-1', file_name: 'doc.pdf', status: 'running' }] })
        }
        if (request.method === 'PUT' && request.url === '/upload/file-1') { res.writeHead(200); res.end(); return }
        return json(res, 404, {})
      },
    })

    const provider = tasks({ baseURL: upstream.url })
    const probe = await provider.probe(callContext())
    expect(probe.available).toBe(true)
    expect(probe.serverVersion).toBe('4.4.6')

    const file = await preparedSource('doc.pdf', '%PDF-1.4 tasks body')
    const submission = await provider.submit(
      canonicalRequest({ files: [file], requiredArtifacts: ['markdown'] }),
      [file],
      callContext(),
    )

    expect(submission.ref).toMatchObject({ provider: 'self-hosted-v1', protocol: 'tasks', taskId: 'task_1' })

    const createReq = requests.find(r => r.method === 'POST' && r.url === '/v1/tasks')
    expect(createReq).toBeDefined()
    const createBody = JSON.parse(createReq!.body.toString('utf8')) as Record<string, unknown>
    expect(createBody).toMatchObject({
      files: [{ file_name: 'doc.pdf', bytes: file.bytes, sha256sum: file.sha256 }],
      ocr_mode: 'auto',
      output_formats: ['default'],
    })

    const putReq = requests.find(r => r.method === 'PUT' && r.url === '/upload/file-1')
    expect(putReq).toBeDefined()
  })

  it('rejects URL sources on the Tasks protocol', async () => {
    const upstream = await fakeUpstream({
      '*': (request, res) => {
        if (request.method === 'GET' && request.url === '/v1/health') return json(res, 200, TASKS_HEALTH)
        if (request.method === 'GET' && request.url === '/v1/tiers') return json(res, 200, { data: [{ id: 'standard' }] })
        return json(res, 404, {})
      },
    })
    const provider = tasks({ baseURL: upstream.url })
    const urlSource = {
      fileId: 'f-url' as never, name: 'remote.pdf', bytes: 0 as const, sha256: 'u'.repeat(64), url: 'https://example.com/a.pdf',
    }
    await expect(
      provider.submit(
        canonicalRequest({ files: [{ fileId: 'f-url' as never, name: 'remote.pdf', bytes: 0, sha256: 'u'.repeat(64) }] }),
        [urlSource],
        callContext(),
      ),
    ).rejects.toMatchObject({ failure: { code: 'UNSUPPORTED_OPTION' } })
  })
})
