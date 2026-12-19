package dev.amai.portfolio.asset.service.impl;

import com.baomidou.mybatisplus.core.toolkit.Wrappers;
import dev.amai.portfolio.asset.api.*;
import dev.amai.portfolio.asset.component.ImageContentValidator;
import dev.amai.portfolio.asset.constant.AssetMessageConstants;
import dev.amai.portfolio.asset.entity.domain.MediaAssetDO;
import dev.amai.portfolio.asset.enums.MediaAssetType;
import dev.amai.portfolio.asset.enums.MediaStatus;
import dev.amai.portfolio.asset.mapper.MediaAssetMapper;
import dev.amai.portfolio.storage.ObjectStorage;
import dev.amai.portfolio.storage.exception.ObjectNotFoundException;
import java.io.IOException;
import dev.amai.portfolio.web.exception.*;
import java.util.Objects;
import java.util.Set;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;
import static dev.amai.portfolio.asset.constant.AssetPolicy.MAX_FILENAME_LENGTH;

/** 文档导入等服务端调用复用统一文件校验、上传、读取及失败补偿，不建立第二套 OSS 生命周期。 */
@Service
public class AssetFileServiceImpl implements AssetFileService {
    private static final Logger LOG = LoggerFactory.getLogger(AssetFileServiceImpl.class);
    private final ImageContentValidator imageContentValidator;
    private final AssetUploadComponent assetUploadComponent;
    private final MediaAssetMapper mediaAssetMapper;
    private final ObjectStorage objectStorage;

    private final TransactionTemplate cleanupTransaction;

    public AssetFileServiceImpl(
            ImageContentValidator imageContentValidator,
            AssetUploadComponent assetUploadComponent,
            MediaAssetMapper mediaAssetMapper,
            ObjectStorage objectStorage,
            PlatformTransactionManager transactionManager) {
        this.imageContentValidator = imageContentValidator;
        this.assetUploadComponent = assetUploadComponent;
        this.mediaAssetMapper = mediaAssetMapper;
        this.objectStorage = objectStorage;
        this.cleanupTransaction = new TransactionTemplate(transactionManager);
        this.cleanupTransaction.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        this.cleanupTransaction.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
    }

    @Override
    public long upload(
            AssetUsage usage, long uploader, String filename, String contentType, byte[] bytes) {
        // 1. 校验用途与字节上限；内存命令不从路径推断权限或文件用途。
        if (usage == null
                || bytes == null
                || bytes.length == 0
                || bytes.length > usage.maxBytes()) {
            throw invalid();
        }
        AssetUploadRequest request;
        // 2. 图片解码重编码；附件只保留安全文件名，使用通用下载 MIME。
        if (usage.assetType() == AssetType.IMAGE) {
            ImageContentValidator.CheckedImage image = imageContentValidator.inspect(bytes, contentType, usage);
            request =
                    new AssetUploadRequest(
                            usage,
                            uploader,
                            imageFilename(filename, image.extension()),
                            image.mime(),
                            image.bytes(),
                            image.width(),
                            image.height());
        } else {
            String name = attachmentFilename(filename);
            request =
                    new AssetUploadRequest(
                            usage,
                            uploader,
                            name,
                            MediaType.APPLICATION_OCTET_STREAM_VALUE,
                            bytes,
                            null,
                            null);
        }
        // 3. 所有用途复用同一 PENDING/READY 生命周期，不各自实现 OSS 上传。
        return assetUploadComponent.upload(request);
    }

    private String attachmentFilename(String filename) {
        String name = filename == null ? "attachment" : filename.replace('\\', '/');
        name = name.substring(name.lastIndexOf('/') + 1).strip();
        if (name.isEmpty()
                || name.length() > MAX_FILENAME_LENGTH
                || name.codePoints().anyMatch(Character::isISOControl)) {
            throw invalid();
        }
        return name;
    }

    @Override
    public String signedUrl(long id) {
        var asset = ready(id);
        try {
            if (MediaAssetType.toApiType(asset.getType()) == AssetType.IMAGE) {
                return objectStorage.accessUrl(asset.getStorageKey()).url();
            }
            String filename = AssetFileContent.safeFilename(asset.getOriginalFilename());
            return objectStorage.downloadUrl(asset.getStorageKey(), filename).url();
        } catch (RuntimeException failure) {
            throw readFailure(id, failure);
        }
    }

    private MediaAssetDO ready(long id) {
        var asset = mediaAssetMapper.selectById(id);
        if (asset == null || !Objects.equals(asset.getStatus(), MediaStatus.READY.code()) || asset.getStorageKey() == null) {
            throw new ApiException(
                    ApiErrorCode.NOT_FOUND, AssetMessageConstants.FILE_CONTENT_NOT_FOUND);
        }
        return asset;
    }

    @Override
    public AssetFileContent openReady(long id) {
        var asset = ready(id);
        try {
            return openContent(asset);
        } catch (IOException | RuntimeException failure) {
            throw readFailure(id, failure);
        }
    }

    private ApiException readFailure(long id, Exception failure) {
        // 两种分发方式都只暴露业务错误，避免 SDK 异常中的对象键或签名进入日志。
        if (failure instanceof ObjectNotFoundException) {
            return new ApiException(ApiErrorCode.NOT_FOUND, AssetMessageConstants.FILE_CONTENT_NOT_FOUND);
        }
        LOG.warn("Asset read failed, assetId={}, failureType={}", id, failure.getClass().getSimpleName());
        return new ApiException(ApiErrorCode.INTERNAL_ERROR, AssetMessageConstants.FILE_READ_FAILED);
    }

    private AssetFileContent openContent(MediaAssetDO asset) throws IOException {
        // 先解析可信类型，再检查存储侧长度；不一致时关闭连接，禁止发送可缓存的成功头。
        var type = MediaAssetType.toApiType(asset.getType());
        long expectedSize = asset.getByteSize();
        var content = objectStorage.open(asset.getStorageKey());
        if (content.byteSize() != expectedSize) {
            content.close();
            throw new IOException("Stored asset length differs from metadata");
        }
        return new AssetFileContent(content.inputStream(), expectedSize, asset.getOriginalFilename(),
                asset.getContentType(), type);
    }

    @Override
    @Transactional(propagation = Propagation.NOT_SUPPORTED)
    public void discardUnbound(Set<Long> ids, long uploader) {
        // 1. 每项独立事务：锁定、验证上传者、检查所有引用，确认未绑定后才删元数据。
        for (long id : ids.stream().sorted().toList()) {
            try {
                String storageKey = cleanupTransaction.execute(status -> {
                    var asset = mediaAssetMapper.selectOne(Wrappers.<MediaAssetDO>lambdaQuery()
                            .eq(MediaAssetDO::getId, id).last("FOR UPDATE"));
                    if (asset == null || !Objects.equals(asset.getUploaderAccountId(), uploader)
                            || mediaAssetMapper.isReferenced(id)) {
                        return null;
                    }
                    return mediaAssetMapper.deleteById(id) == 1 ? asset.getStorageKey() : null;
                });
                // 2. 数据库提交后才清理 OSS；失败留下可排查的孤儿对象，不反向恢复无引用元数据。
                if (storageKey != null) {
                    objectStorage.delete(storageKey);
                }
            } catch (RuntimeException failure) {
                LOG.warn("Unbound asset cleanup failed, assetId={}, failureType={}",
                        id, failure.getClass().getSimpleName());
            }
        }
    }

    private String imageFilename(String filename, String extension) {
        String name = filename == null ? "image" : filename.replace('\\', '/');
        name = name.substring(name.lastIndexOf('/') + 1).strip();
        if (name.isBlank() || name.length() > MAX_FILENAME_LENGTH
                || name.codePoints().anyMatch(Character::isISOControl)) {
            throw invalid();
        }
        int dot = name.lastIndexOf('.');
        String basename = dot > 0 ? name.substring(0, dot) : name;
        // WebP 等经转码后保留可读文件名，但扩展名必须与实际编码一致。
        return basename.substring(0, Math.min(basename.length(),
                MAX_FILENAME_LENGTH - extension.length() - 1)) + "." + extension;
    }

    private ApiException invalid() {
        return new ApiException(
                ApiErrorCode.VALIDATION_FAILED, AssetMessageConstants.FILE_METADATA_INVALID);
    }
}
