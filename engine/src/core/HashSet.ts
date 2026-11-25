/**
 * HashSet：提供渲染器共享的基础数据结构与通用工具。
 */

import { HashMap, type KeyEqualityFunction, type KeyHashFunction } from "./HashMap.js";
import { equalsViaMethod, hashViaMethod } from "./memoryUtils.js";
