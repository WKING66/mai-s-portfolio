package dev.amai.portfolio.asset.api;

/** 资产域的就绪元数据与同域媒体路径；业务引用与上传者归属不由 URL 决定。 */
public record AssetResourceData(
        Long id,

        AssetType type,

        AssetUsage usage,

        Long uploaderAccountId,

        String originalFilename,

        String contentType,

        long byteSize,

        String resourceUrl) {}
