package dev.amai.portfolio.document.api;

/**
 * 一次文档发布状态或属性变更可携带的授权及索引选项。
 *
 * @param visibilityLevel 新的可见性等级编码，省略时保留当前等级
 * @param aiIndexEnabled 是否启用 AI 索引，省略时保留当前开关
 * @param indexBuildMode 构建调度模式编码，省略时立即调度
 * @param purgeVectorPayload 来源失去索引资格时是否要求彻底清除向量数据
 */
public record DocumentPublicationOptions(
        Integer visibilityLevel,

        Boolean aiIndexEnabled,

        Integer indexBuildMode,

        boolean purgeVectorPayload) {}
