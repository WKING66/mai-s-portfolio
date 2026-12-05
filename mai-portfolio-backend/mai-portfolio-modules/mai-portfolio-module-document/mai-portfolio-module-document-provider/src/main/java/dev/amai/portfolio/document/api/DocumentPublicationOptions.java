package dev.amai.portfolio.document.api;

//一次文档发布状态或属性变更可携带的授权及索引选项。
public record DocumentPublicationOptions(
        //新的可见性等级编码，省略时保留当前等级
        Integer visibilityLevel,

        //是否启用 AI 索引，省略时保留当前开关
        Boolean aiIndexEnabled,

        //构建调度模式编码，省略时立即调度
        Integer indexBuildMode,

        //来源失去索引资格时是否要求彻底清除向量数据
        boolean purgeVectorPayload) {
    /** 判断本次请求是否指定授权、调度或清理动作。 */
    public boolean hasChanges() {
        return visibilityLevel != null || aiIndexEnabled != null || indexBuildMode != null || purgeVectorPayload;
    }
}
