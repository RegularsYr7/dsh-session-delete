/**
 * 包入口：实现放在 src/index.js，lib 只做转出，避免维护两份代码。
 * 宿主（DSH）按包装清单的 main 字段解析到这里，读 name / inject / apply。
 */
export { apply, name, inject, planDeletion, applyDeletion, restoreBundle, findSessionDirs, inspectWorkspaceRegistry, resolveDshHome } from '../src/index.js'
