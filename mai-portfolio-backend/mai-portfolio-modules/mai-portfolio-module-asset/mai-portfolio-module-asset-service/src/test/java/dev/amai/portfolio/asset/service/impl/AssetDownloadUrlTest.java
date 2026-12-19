package dev.amai.portfolio.asset.service.impl;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

import com.baomidou.mybatisplus.core.MybatisConfiguration;
import com.baomidou.mybatisplus.core.metadata.TableInfoHelper;
import dev.amai.portfolio.asset.api.AssetType;
import dev.amai.portfolio.asset.api.AssetView;
import dev.amai.portfolio.asset.component.MediaPathFactory;
import dev.amai.portfolio.asset.api.AssetUsage;
import dev.amai.portfolio.asset.entity.domain.MediaAssetDO;
import dev.amai.portfolio.asset.enums.MediaAssetType;
import dev.amai.portfolio.asset.enums.MediaStatus;
import dev.amai.portfolio.asset.mapper.MediaAssetMapper;
import dev.amai.portfolio.storage.ObjectStorage;
import dev.amai.portfolio.storage.StoredObjectAccessUrl;
import dev.amai.portfolio.storage.exception.ObjectStorageException;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import java.time.Instant;
import java.util.List;
import org.springframework.transaction.PlatformTransactionManager;
import java.util.Set;
import org.apache.ibatis.builder.MapperBuilderAssistant;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class AssetDownloadUrlTest {
    @BeforeAll
    static void initializeMetadata() {
        TableInfoHelper.initTableInfo(
                new MapperBuilderAssistant(new MybatisConfiguration(), "attachment-download-test"),
                MediaAssetDO.class);
    }

    @ParameterizedTest
    @ValueSource(strings = {"report.pdf", "archive.tar.gz", "说明 文档+v2.docx", "table.xlsx", "README"})
    void attachmentProjectionUsesStoredFilenameForExistingBinObjects(String filename) {
        MediaAssetMapper mediaAssetMapper = mock(MediaAssetMapper.class);
        var asset = readyAsset(AssetType.FILE, "ATTACHMENT", filename, "assets/attachments/legacy.bin");
        when(mediaAssetMapper.selectList(any())).thenReturn(List.of(asset));

        var result = new AssetQueryServiceImpl(mediaAssetMapper, new MediaPathFactory("00".repeat(32)))
                .findReady(Set.of(asset.getId()), AssetType.FILE, AssetView.PRIVATE);

        assertThat(result.get(asset.getId()).resourceUrl()).isEqualTo("/api/v1/media/private/19");
        assertThat(result.get(asset.getId()).originalFilename()).isEqualTo(filename);
    }

    @Test
    void imagesKeepDisplayUrlsWithoutForcingDownload() {
        MediaAssetMapper mediaAssetMapper = mock(MediaAssetMapper.class);
        var asset = readyAsset(AssetType.IMAGE, "IMAGE", "image.png", "assets/images/image.png");
        when(mediaAssetMapper.selectList(any())).thenReturn(List.of(asset));

        var result = new AssetQueryServiceImpl(mediaAssetMapper, new MediaPathFactory("00".repeat(32)))
                .findReady(Set.of(asset.getId()), AssetType.IMAGE, AssetView.PUBLIC);

        assertThat(result.get(asset.getId()).resourceUrl()).matches("/api/v1/media/public/19/[0-9a-f]{32}");
    }

    @Test
    void mixedDocumentAssetsUseOneMetadataQueryAndKeepEachDownloadMode() {
        MediaAssetMapper mediaAssetMapper = mock(MediaAssetMapper.class);
        var image = readyAsset(AssetType.IMAGE, "IMAGE", "image.png", "assets/image.png");
        var attachment = readyAsset(AssetType.FILE, "ATTACHMENT", "原文件.pdf", "assets/file.bin");
        attachment.setId(20L);
        when(mediaAssetMapper.selectList(any())).thenReturn(List.of(image, attachment));

        var result = new AssetQueryServiceImpl(mediaAssetMapper, new MediaPathFactory("00".repeat(32)))
                .findReady(Set.of(image.getId(), attachment.getId()), AssetView.PUBLIC);

        assertThat(result).hasSize(2);
        assertThat(result.get(19L).type()).isEqualTo(AssetType.IMAGE);
        assertThat(result.get(20L).type()).isEqualTo(AssetType.FILE);
        assertThat(result.get(20L).originalFilename()).isEqualTo("原文件.pdf");
        assertThat(result.get(20L).resourceUrl()).matches("/api/v1/media/public/20/[0-9a-f]{32}");
        verify(mediaAssetMapper).selectList(any());
        verifyNoMoreInteractions(mediaAssetMapper);
    }

    @Test
    void directDeliverySignsImagesAndPreservesOriginalAttachmentNames() {
        var mapper = mock(MediaAssetMapper.class);
        var storage = mock(ObjectStorage.class);
        var files = new AssetFileServiceImpl(null, null, mapper, storage, mock(PlatformTransactionManager.class));
        var image = readyAsset(AssetType.IMAGE, "IMAGE", "icon.png", "images/icon.png");
        var file = readyAsset(AssetType.FILE, "ATTACHMENT", "报告.pdf", "files/legacy.bin");
        file.setId(20L);
        when(mapper.selectById(19L)).thenReturn(image);
        when(mapper.selectById(20L)).thenReturn(file);
        when(storage.accessUrl("images/icon.png")).thenReturn(new StoredObjectAccessUrl("image-url", Instant.now()));
        when(storage.downloadUrl("files/legacy.bin", "报告.pdf"))
                .thenReturn(new StoredObjectAccessUrl("attachment-url", Instant.now()));
        assertThat(files.signedUrl(19L)).isEqualTo("image-url");
        assertThat(files.signedUrl(20L)).isEqualTo("attachment-url");
        verify(storage).accessUrl("images/icon.png");
        verify(storage).downloadUrl("files/legacy.bin", "报告.pdf");
        verifyNoMoreInteractions(storage);
    }

    @Test
    void directAttachmentUsesProxyFallbackAndMasksSigningFailure() {
        var mapper = mock(MediaAssetMapper.class);
        var storage = mock(ObjectStorage.class);
        var files = new AssetFileServiceImpl(null, null, mapper, storage, mock(PlatformTransactionManager.class));
        // 上传校验允许单点文件名；两种下载方式都必须用同一个安全名称。
        when(mapper.selectById(19L)).thenReturn(readyAsset(AssetType.FILE, "ATTACHMENT", ".", "files/object"));
        when(storage.downloadUrl("files/object", "attachment"))
                .thenThrow(new ObjectStorageException("sensitive signing details"));
        assertThatThrownBy(() -> files.signedUrl(19L))
                .isInstanceOfSatisfying(ApiException.class, error -> {
                    assertThat(error.code()).isEqualTo(ApiErrorCode.INTERNAL_ERROR);
                    assertThat(error.getMessage()).isEqualTo("资源读取失败，请重试");
                });
        verify(storage).downloadUrl("files/object", "attachment");
        verifyNoMoreInteractions(storage);
    }

    private static MediaAssetDO readyAsset(
            AssetType type, String usage, String filename, String storageKey) {
        var asset = new MediaAssetDO();
        asset.setId(19L);
        asset.setType(MediaAssetType.from(type).code());
        asset.setStatus(MediaStatus.READY.code());
        asset.setUsage(AssetUsage.valueOf(usage).code());
        asset.setOriginalFilename(filename);
        asset.setStorageKey(storageKey);
        asset.setContentType(type == AssetType.IMAGE ? "image/png" : "application/octet-stream");
        asset.setByteSize(12L);
        return asset;
    }
}
