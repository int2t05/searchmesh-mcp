// 构建生成产物与锁文件的精确排除清单（零副作用共享常量，供审查脚本单点定义并对外 re-export）。
/** @type {readonly string[]} */
export const EXCLUDED_EXACT_PATHS = Object.freeze(["package-lock.json"]);
