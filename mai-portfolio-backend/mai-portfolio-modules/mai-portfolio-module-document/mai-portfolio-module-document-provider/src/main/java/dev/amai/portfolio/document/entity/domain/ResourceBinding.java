package dev.amai.portfolio.document.entity.domain;

import dev.amai.portfolio.document.enums.ResourceType;

/** 只提交新引用的来源，状态与访问路径由服务端决定。 */
public record ResourceBinding(
        String key,

        ResourceType type,

        Long assetId,

        String remoteUrl) {}
