/**
 * Turn a raw native-loading failure into something a customer can act on.
 *
 * Win32 error 126 (`The specified module could not be found`) names the .node
 * file, not the DLL that is actually missing, so the message that reaches the
 * UI is unreadable and support has to guess. The overwhelmingly common cause on
 * a clean Windows machine is a missing VC++ runtime; say so and name the fix.
 */
const VC_RUNTIME_HINT = '原因：这台电脑缺少微软 VC++ 运行库，弹幕识别（OCR）无法启动。'
  + '请安装 vc_redist.x64.exe（微软官方，约 25 MB），装完重启电脑再打开控制台；'
  + '安装包可向技术支持索取。'

const NATIVE_LOAD_FAILURE = /onnxruntime_binding|onnxruntime\.dll|ERR_DLOPEN_FAILED|NODE_MODULE_VERSION/i

export function isNativeLoadFailure(message) {
  return NATIVE_LOAD_FAILURE.test(String(message ?? ''))
}

export function explainNativeError(message) {
  const text = String(message ?? '')
  if (!text || !NATIVE_LOAD_FAILURE.test(text)) return text
  if (text.includes(VC_RUNTIME_HINT)) return text
  return text + ' ' + VC_RUNTIME_HINT
}
