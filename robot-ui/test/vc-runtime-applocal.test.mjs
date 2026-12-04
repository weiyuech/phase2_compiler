/**
 * Regression cover for the "copied win-unpacked folder" failure mode.
 *
 * A customer ran a hand-copied build folder, not the Setup installer, so the
 * NSIS vc_redist step never ran and onnxruntime_binding.node failed to load
 * with Win32 error 126. These tests pin the three things that keep it fixed:
 * the CRT is staged into the package, CI refuses a package without it, and the
 * UI explains the error instead of printing a raw loader message.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { stageVcRuntime, VC_RUNTIME_OPTIONAL, VC_RUNTIME_REQUIRED } from '../scripts/lib/vc-runtime.mjs'
import { explainNativeError, isNativeLoadFailure } from '../src/renderer/src/lib/native-error-hint.mjs'

const REAL_FAILURE = '弹幕识别无法启动：OCR 引擎不可用（The specified module could not be found. '
  + '\\\\?\\C:\\Users\\operator\\Desktop\\robot-live-ui\\resources\\backend'
  + '\\node_modules\\onnxruntime-node\\bin\\napi-v6\\win32\\x64\\onnxruntime_binding.node）。'
  + '请导出诊断日志发给技术支持。'

function fixture({ omit = [], omitOptional = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'vc-runtime-'))
  const sourceDir = join(root, 'System32')
  const targetDir = join(root, 'napi-v6/win32/x64')
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(targetDir, { recursive: true })
  for (const name of VC_RUNTIME_REQUIRED) {
    if (!omit.includes(name)) writeFileSync(join(sourceDir, name), Buffer.alloc(96, 7))
  }
  for (const name of VC_RUNTIME_OPTIONAL) {
    if (!omitOptional.includes(name)) writeFileSync(join(sourceDir, name), Buffer.alloc(64, 3))
  }
  return { sourceDir, targetDir, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test('app-local CRT staging copies the required DLLs beside onnxruntime_binding.node', () => {
  const { sourceDir, targetDir, cleanup } = fixture()
  try {
    const staged = stageVcRuntime({ sourceDir, targetDir })
    for (const name of VC_RUNTIME_REQUIRED) {
      assert.ok(existsSync(join(targetDir, name)), name + ' must be staged next to the addon')
    }
    for (const name of VC_RUNTIME_OPTIONAL) {
      assert.ok(existsSync(join(targetDir, name)), name + ' is present on this machine and must be staged too')
    }
    assert.equal(staged.length, VC_RUNTIME_REQUIRED.length + VC_RUNTIME_OPTIONAL.length)
    assert.ok(staged.every(item => item.bytes > 0), 'Staged files must not be empty')
  } finally { cleanup() }
})

test('app-local CRT staging tolerates absent optional DLLs', () => {
  const { sourceDir, targetDir, cleanup } = fixture({ omitOptional: VC_RUNTIME_OPTIONAL })
  try {
    const staged = stageVcRuntime({ sourceDir, targetDir })
    assert.deepEqual(staged.map(item => item.name).sort(), [...VC_RUNTIME_REQUIRED].sort())
  } finally { cleanup() }
})

test('a build machine without the CRT fails instead of shipping a broken package', () => {
  const { sourceDir, targetDir, cleanup } = fixture({ omit: ['vcruntime140_1.dll'] })
  try {
    assert.throws(
      () => stageVcRuntime({ sourceDir, targetDir }),
      /vcruntime140_1\.dll[\s\S]*Visual C\+\+ 2015-2022 x64/,
    )
    // Nothing is staged when the check fails, so a partial tree cannot ship.
    assert.ok(!existsSync(join(targetDir, 'msvcp140.dll')), 'No file may be copied before validation passes')
  } finally { cleanup() }
})

test('the Windows packaging step stages the CRT into the packaged ONNX directory', () => {
  const prepare = readFileSync(new URL('../scripts/prepare-backend.mjs', import.meta.url), 'utf8')
  assert.match(prepare, /import \{ stageVcRuntime \} from '\.\/lib\/vc-runtime\.mjs'/)
  assert.match(prepare, /napi-v6\/win32\/x64/)
  assert.match(prepare, /process\.platform === 'win32'[\s\S]*stageVcRuntime\(/)
  assert.match(prepare, /SystemRoot/)
})

test('CI refuses a win-unpacked tree that lacks the app-local CRT', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/windows-package.yml', import.meta.url), 'utf8')
  for (const name of VC_RUNTIME_REQUIRED) {
    assert.ok(
      workflow.includes('napi-v6/win32/x64/' + name),
      name + ' must be part of the packaged-tree check',
    )
  }
})

test('the packaged runtime report verifies the app-local CRT itself', () => {
  const verifier = readFileSync(new URL('../scripts/verify-packaged-runtime.mjs', import.meta.url), 'utf8')
  assert.match(verifier, /await check\('vc-runtime-applocal'/)
  assert.match(verifier, /VC_RUNTIME_REQUIRED/)
})

test('the raw loader failure is explained in terms the customer can act on', () => {
  assert.ok(isNativeLoadFailure(REAL_FAILURE))
  const explained = explainNativeError(REAL_FAILURE)
  assert.ok(explained.startsWith(REAL_FAILURE), 'The original message must survive for support')
  assert.match(explained, /VC\+\+ 运行库/)
  assert.match(explained, /vc_redist\.x64\.exe/)
  assert.equal(explainNativeError(explained), explained, 'Explaining twice must not duplicate the hint')
})

test('unrelated backend errors are passed through untouched', () => {
  const other = '播放失败：找不到音频设备'
  assert.equal(isNativeLoadFailure(other), false)
  assert.equal(explainNativeError(other), other)
  assert.equal(explainNativeError(''), '')
  assert.equal(explainNativeError(undefined), '')
})
