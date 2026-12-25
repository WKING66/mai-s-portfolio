package dev.amai.portfolio.document.entity.vo;

import dev.amai.portfolio.document.enums.*;

/** 版本资源的当前展示投影；未就绪文件没有 URL，originalUri 与 errorMessage 仅对管理投影开放。 */
public record DocumentResourceVo(
        // 正文引用键
        String key,

        // 图片或附件
        ResourceType type,

        // 当前引用可用状态
        ResourceStatus status,

        // 持久绑定独立于预览可用性
        ResourceStatus bindingStatus,

        // 资产 ID
        Long assetId,

        // 当前业务视图的同域路径，未就绪时为空
        String resourceUrl,

        // 管理视图的原始来源
        String originalUri,

        // 下载或另存使用的文件名
        String filename,

        // 媒体 MIME 类型
        String contentType,

        // 管理视图的问题说明
        String errorMessage) {}
