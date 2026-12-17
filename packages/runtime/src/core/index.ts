/**
 * 编排层出口：声明式入口（defineFunction）、路由表、中间件管道、定时事件归一与任务调度。
 * 复用约定：业务函数从 `packages/runtime/src` 的 middleware 汇总出口或本目录取用，不直接引用内部文件。
 * 关键约束：本层只做编排，不包含 HTTP 解析、响应渲染与任何业务语义。
 */
export {
    defineFunction,
    type DefineFunctionOptions,
    type RouteContext,
    type RouteDefinition,
    type RouteHandler,
} from './define-function'
export { type PipelineContext, type PipelineMiddleware, runPipeline } from './pipeline'
export {
    createRouteTable,
    type RouteLookup,
    type RouteMatch,
    type RouteMiss,
    type RouteTable,
} from './router'
export {
    createScheduler,
    type Scheduler,
    type SchedulerOptions,
    type SchedulerSummary,
    type ScheduledTask,
    type TaskContext,
    type TaskFailure,
    type TaskLockStore,
    type TaskResult,
    type TaskSkipReason,
    type TaskStatus,
} from './scheduler'
export { isTimerEvent, normalizeTimerEvent, TimerEventError, type TimerEvent } from './timer'
