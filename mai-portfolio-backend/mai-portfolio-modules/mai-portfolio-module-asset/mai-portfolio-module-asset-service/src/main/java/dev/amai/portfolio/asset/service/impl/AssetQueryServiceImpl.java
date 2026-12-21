package dev.amai.portfolio.asset.service.impl;

import com.baomidou.mybatisplus.core.toolkit.Wrappers;
import dev.amai.portfolio.asset.api.AssetMetadataData;
import dev.amai.portfolio.asset.api.AssetQueryService;
import dev.amai.portfolio.asset.api.AssetResourceData;
import dev.amai.portfolio.asset.api.AssetType;
import dev.amai.portfolio.asset.api.AssetView;
import dev.amai.portfolio.asset.component.MediaPathFactory;
import dev.amai.portfolio.asset.convert.AssetConvert;
import dev.amai.portfolio.asset.entity.domain.MediaAssetDO;
import dev.amai.portfolio.asset.enums.MediaAssetType;
import dev.amai.portfolio.asset.enums.MediaStatus;
import dev.amai.portfolio.asset.mapper.MediaAssetMapper;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import java.util.HashMap;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/** 元数据与位置归资产域，是否展示该引用归业务域；不从路径反推用途。 */
@Service
public class AssetQueryServiceImpl implements AssetQueryService {
    private final MediaAssetMapper mediaAssetMapper;
    private final MediaPathFactory paths;

    public AssetQueryServiceImpl(MediaAssetMapper mediaAssetMapper, MediaPathFactory paths) {
        this.mediaAssetMapper = mediaAssetMapper;
        this.paths = paths;
    }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public Map<Long, AssetMetadataData> lockReady(Set<Long> assetIds) {
        if (assetIds.isEmpty()) {
            return Map.of();
        }
        var assets = mediaAssetMapper.selectList(Wrappers.<MediaAssetDO>lambdaQuery()
                .in(MediaAssetDO::getId, assetIds)
                .orderByAsc(MediaAssetDO::getId).last("FOR UPDATE"));
        if (assets.size() != assetIds.size()
                || assets.stream()
                        .anyMatch(asset -> asset.getStatus() != MediaStatus.READY.code())) {
            throw new ApiException(ApiErrorCode.VALIDATION_FAILED, "引用资源不存在或尚未就绪，请重新上传");
        }
        return assets.stream()
                .collect(Collectors.toMap(MediaAssetDO::getId, AssetConvert.MAPPER::to));
    }

    @Override
    public Optional<AssetMetadataData> findReadyMetadata(Long assetId) {
        if (assetId == null || assetId < 1) {
            return Optional.empty();
        }
        MediaAssetDO asset = mediaAssetMapper.selectById(assetId);
        if (asset == null
                || asset.getStatus() == null
                || asset.getStatus() != MediaStatus.READY.code()) {
            return Optional.empty();
        }
        return Optional.of(AssetConvert.MAPPER.to(asset));
    }

    @Override
    public Optional<AssetResourceData> findReady(Long assetId, AssetType expectedType, AssetView view) {
        if (assetId == null || assetId < 1) {
            return Optional.empty();
        }
        return Optional.ofNullable(findReady(Set.of(assetId), expectedType, view).get(assetId));
    }

    @Override
    public Map<Long, AssetResourceData> findReady(Set<Long> assetIds, AssetView view) {
        return readyResources(assetIds, null, view);
    }

    @Override
    public Map<Long, AssetResourceData> findReady(Set<Long> assetIds, AssetType expectedType, AssetView view) {
        if (expectedType == null) {
            return Map.of();
        }
        return readyResources(assetIds, expectedType, view);
    }

    private Map<Long, AssetResourceData> readyResources(Set<Long> assetIds, AssetType expectedType, AssetView view) {
        // 1. 没有文件引用就不读库；图片和附件共用一批查询，路径由业务视图决定。
        if (assetIds == null || assetIds.isEmpty()) {
            return Map.of();
        }
        Set<Long> ids =
                assetIds.stream()
                        .filter(id -> id != null && id > 0)
                        .collect(Collectors.toSet());
        if (ids.isEmpty()) {
            return Map.of();
        }
        // 2. 一次读取匹配类型的 READY 资产，业务是否展示由引用方决定。
        var mediaAssets =
                mediaAssetMapper.selectList(
                        Wrappers.<MediaAssetDO>lambdaQuery()
                                .in(MediaAssetDO::getId, ids)
                                .eq(MediaAssetDO::getStatus, MediaStatus.READY.code())
                                .eq(expectedType != null, MediaAssetDO::getType,
                                        expectedType == null ? null : MediaAssetType.from(expectedType).code()));
        var resourcesById = new HashMap<Long, AssetResourceData>();
        for (MediaAssetDO asset : mediaAssets) {
            if (!hasFileMetadata(asset)) {
                continue;
            }
            resourcesById.put(asset.getId(), AssetConvert.MAPPER.to(asset, paths.path(asset.getId(), view)));
        }
        return Map.copyOf(resourcesById);
    }

    private boolean hasFileMetadata(MediaAssetDO asset) {
        return asset.getStorageKey() != null && !asset.getStorageKey().isBlank()
                && asset.getUsage() != null && asset.getContentType() != null
                && asset.getByteSize() != null && asset.getByteSize() > 0;
    }
}
