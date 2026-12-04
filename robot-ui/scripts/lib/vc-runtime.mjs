/**
 * App-local deployment of the MSVC C++ runtime next to onnxruntime.dll.
 *
 * onnxruntime.dll links the VC++ runtime dynamically. A Setup.exe install runs
 * vc_redist and puts it in System32, but a copied win-unpacked folder performs
 * no install step at all — so the same build fails with `The specified module
 * could not be found` (Win32 error 126) on any machine that never had a VC++
 * runtime. Carrying the CRT beside the addon removes that dependency:
 * Node loads .node files with LOAD_WITH_ALTERED_SEARCH_PATH, so Windows
 * resolves the addon's dependencies from the addon's own directory first.
 *
 * Redistribution of these specific files is allowed by the Visual Studio
 * redistributable licence. They are taken from the build machine's own
 * System32 so their version always matches the toolchain that produced the
 * addon; a newer CRT is backward compatible with an addon built against an
 * older one.
 */
import { cpSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const VC_RUNTIME_REQUIRED = Object.freeze([
  'msvcp140.dll',
  'vcruntime140.dll',
  'vcruntime140_1.dll',
])

// Not present on every build machine and not needed by ONNX Runtime's own
// code paths, but some STL builds pull them in. Copied when available.
export const VC_RUNTIME_OPTIONAL = Object.freeze([
  'msvcp140_1.dll',
  'msvcp140_2.dll',
  'concrt140.dll',
])

/**
 * Copy the CRT DLLs into the directory that holds onnxruntime_binding.node.
 * Throws instead of shipping a package that will fail on a clean machine.
 * Returns the staged files with their sizes so the build log proves what went in.
 */
export function stageVcRuntime({
  sourceDir,
  targetDir,
  required = VC_RUNTIME_REQUIRED,
  optional = VC_RUNTIME_OPTIONAL,
}) {
  const missing = required.filter(name => !existsSync(join(sourceDir, name)))
  if (missing.length > 0) {
    // Fail before copying anything: a half-staged package is worse than no package.
    throw new Error(
      'Build machine is missing the VC++ runtime: ' + missing.join(', ')
      + '. Install the Microsoft Visual C++ 2015-2022 x64 redistributable on the build machine.',
    )
  }
  const staged = []
  for (const name of [...required, ...optional]) {
    const source = join(sourceDir, name)
    if (!existsSync(source)) continue
    const target = join(targetDir, name)
    cpSync(source, target)
    staged.push({ name, bytes: statSync(target).size })
  }
  return staged
}
