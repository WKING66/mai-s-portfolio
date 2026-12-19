package dev.amai.portfolio.asset.service.impl;

import dev.amai.portfolio.asset.api.AssetView;
import dev.amai.portfolio.asset.api.AssetMetadataData;
import dev.amai.portfolio.asset.api.AssetFileService;
import dev.amai.portfolio.asset.api.AssetQueryService;
import dev.amai.portfolio.asset.api.AssetResourceData;
import dev.amai.portfolio.asset.api.AssetType;
import dev.amai.portfolio.asset.api.AssetUsage;
import dev.amai.portfolio.asset.component.ImageContentValidator;
import dev.amai.portfolio.asset.constant.AssetMessageConstants;
import dev.amai.portfolio.asset.convert.AssetConvert;
import dev.amai.portfolio.asset.entity.vo.AssetVo;
import dev.amai.portfolio.asset.service.AssetService;
import dev.amai.portfolio.security.context.AccountContext;
import dev.amai.portfolio.system.api.AuthConstants;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import java.io.IOException;
import java.util.Objects;
import org.springframework.stereotype.Service;
import org.springframework.web.multipart.MultipartFile;

/** 一套文件接收、内容校验与资产上传编排；用途差异不复制 Service。 */
@Service
public class AssetServiceImpl implements AssetService {
    private final ImageContentValidator imageContentValidator;
    private final AssetFileService assetFileService;
    private final AssetQueryService assetQueryService;
    public AssetServiceImpl(
            ImageContentValidator imageContentValidator,
            AssetFileService assetFileService,
            AssetQueryService assetQueryService) {
        this.imageContentValidator = imageContentValidator;
        this.assetFileService = assetFileService;
        this.assetQueryService = assetQueryService;
    }

    @Override
    public AssetMetadataData requireReadable(Long assetId) {
        // 1. 直接从共享上下文取当前账号，不接受客户端指定上传者。
        var account = AccountContext.currentAccount();
        long accountId = account.id();
        var metadata =
                assetQueryService
                        .findReadyMetadata(assetId)
                        .orElseThrow(
                                () ->
                                        new ApiException(
                                                ApiErrorCode.NOT_FOUND,
                                                AssetMessageConstants.ASSET_NOT_FOUND));
        // 查询接口只允许上传者或 OWNER；公开引用地址从公开业务投影获取。
        if (!Objects.equals(metadata.uploaderAccountId(), accountId)
                && !account.roles().contains(AuthConstants.OWNER_ROLE)) {
            throw new ApiException(ApiErrorCode.FORBIDDEN, "无权访问他人上传的资产");
        }
        return metadata;
    }

    @Override
    public AssetVo resource(Long assetId) {
        var metadata = requireReadable(assetId);
        var resource =
                assetQueryService
                        .findReady(assetId, metadata.type(), AssetView.PRIVATE)
                        .orElseThrow(
                                () ->
                                        new ApiException(
                                                ApiErrorCode.NOT_FOUND,
                                                AssetMessageConstants.ASSET_NOT_FOUND));
        return AssetConvert.MAPPER.to(resource);
    }

    @Override
    public AssetVo upload(MultipartFile file, AssetUsage usage) {
        // 1. 直接从共享上下文取当前账号，不接受客户端指定上传者。
        long accountId = AccountContext.currentAccount().id();
        if (usage == null) {
            throw invalid(AssetMessageConstants.UPLOAD_INVALID);
        }
        byte[] bytes = readUpload(file, usage);
        // 3. 复用文件校验与唯一上传生命周期；成功后查询 READY 元数据及私有媒体路径。
        long id =
                assetFileService.upload(
                        usage, accountId, file.getOriginalFilename(), file.getContentType(), bytes);
        AssetResourceData resource =
                assetQueryService
                        .findReady(id, usage.assetType(), AssetView.PRIVATE)
                        .orElseThrow(
                                () ->
                                        new ApiException(
                                                ApiErrorCode.INTERNAL_ERROR,
                                                AssetMessageConstants.UPLOAD_FAILED));
        return AssetConvert.MAPPER.to(resource);
    }

    private byte[] readUpload(MultipartFile file, AssetUsage usage) {
        // 2. 先按用途校验声明大小，再有界读取，多读一字节识别不可靠的长度声明。
        if (file == null || file.isEmpty()) {
            throw invalid(AssetMessageConstants.FILE_EMPTY);
        }
        int limit =
                usage.assetType() == AssetType.IMAGE
                        ? imageContentValidator.maxBytes(usage)
                        : usage.maxBytes();
        if (file.getSize() > limit) {
            throw invalid(AssetMessageConstants.FILE_TOO_LARGE);
        }
        // 最多读取 limit + 1 字节，既避免大文件撑爆内存，又能识别伪造的声明长度。
        byte[] bytes;
        try (var input = file.getInputStream()) {
            bytes = input.readNBytes(limit + 1);
        } catch (IOException failure) {
            throw invalid(AssetMessageConstants.UPLOAD_INVALID);
        }
        // 对实际读出的字节流二次判空与判超限，确保后续存储与校验只面对合法载荷。
        if (bytes.length == 0) {
            throw invalid(AssetMessageConstants.FILE_EMPTY);
        }
        if (bytes.length > limit) {
            throw invalid(AssetMessageConstants.FILE_TOO_LARGE);
        }
        return bytes;
    }

    private ApiException invalid(String message) {
        return new ApiException(ApiErrorCode.VALIDATION_FAILED, message);
    }
}
