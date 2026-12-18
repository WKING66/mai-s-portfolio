package dev.amai.portfolio.asset.component;

import dev.amai.portfolio.asset.api.AssetView;
import dev.amai.portfolio.common.event.PublicMediaChanged;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.transaction.event.TransactionalEventListener;
import org.springframework.util.DigestUtils;

/** 在事务提交后失效网关缓存，失败时记录资产 ID 供运维精准补删。 */
@Component
public class PublicMediaCache {
    private static final Logger LOG = LoggerFactory.getLogger(PublicMediaCache.class);
    private final MediaPathFactory paths;
    private final Path directory;

    public PublicMediaCache(MediaPathFactory paths, @Value("${portfolio.media.cache-directory:}") String directory) {
        this.paths = paths;
        this.directory = directory.isBlank() ? null : Path.of(directory).toAbsolutePath().normalize();
    }

    @TransactionalEventListener
    public void invalidate(PublicMediaChanged change) {
        // 无网关的本地开发不配置此目录。部署时只删扁平缓存文件，原件由存储层管理。
        if (directory != null) {
            change.assetIds().forEach(this::deleteEntry);
        }
    }

    private void deleteEntry(long id) {
        String path = paths.path(id, AssetView.PUBLIC);
        String digest = DigestUtils.md5DigestAsHex(path.getBytes(StandardCharsets.UTF_8));
        try {
            Files.deleteIfExists(directory.resolve(digest));
        } catch (IOException | SecurityException failure) {
            LOG.error("Public media cache deletion failed, assetId={}, failureType={}",
                    id, failure.getClass().getSimpleName());
        }
    }
}
