package dev.amai.portfolio.common.event;

import java.util.Set;

/** 同一写事务涉及的旧、新公开媒体 ID，供网关在提交后失效缓存。 */
public record PublicMediaChanged(
        // 包括之前未公开而可能被负缓存的资产
        Set<Long> assetIds) {
    public PublicMediaChanged {
        assetIds = Set.copyOf(assetIds);
    }
}
