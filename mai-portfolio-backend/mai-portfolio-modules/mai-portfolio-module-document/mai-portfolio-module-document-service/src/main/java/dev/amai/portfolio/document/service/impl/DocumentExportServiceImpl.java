package dev.amai.portfolio.document.service.impl;

import static dev.amai.portfolio.document.constant.DocumentPolicy.IO_BUFFER_BYTES;
import static dev.amai.portfolio.document.constant.DocumentPolicy.MARKDOWN_EXTENSION;

import dev.amai.portfolio.asset.api.AssetFileService;
import dev.amai.portfolio.document.api.DocumentExportService;
import dev.amai.portfolio.document.component.DocumentRenderer;
import dev.amai.portfolio.document.entity.domain.Document;
import dev.amai.portfolio.document.entity.domain.DocumentExport;
import dev.amai.portfolio.document.enums.ResourceStatus;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import java.io.IOException;
import java.io.OutputStream;
import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

/** 已授权文档导出：正文模式使用远程链接，携带资源时将正文与资源流式写入 ZIP。 */
@Service
public class DocumentExportServiceImpl implements DocumentExportService {
    private static final String MARKDOWN_CONTENT_TYPE = "text/markdown;charset=UTF-8";
    private static final String ZIP_CONTENT_TYPE = "application/zip";
    private static final String ZIP_EXTENSION = ".zip";
    private static final String RESOURCE_DIRECTORY = "resources/";
    private static final String DEFAULT_ATTACHMENT_FILENAME = "attachment.bin";
    private static final String DEFAULT_DOCUMENT_FILENAME = "article";
    private static final Logger LOG = LoggerFactory.getLogger(DocumentExportServiceImpl.class);

    /** 失败时释放压缩器但不写中央目录，禁止把部分资源包装成完整 ZIP。 */
    private static class ExportZip extends ZipOutputStream {
        ExportZip(OutputStream output) {
            super(output, StandardCharsets.UTF_8);
        }

        void release() {
            def.end();
        }
    }

    private final AssetFileService assetFileService;
    private final DocumentRenderer documentRenderer;
    private final String siteOrigin;

    public DocumentExportServiceImpl(
            AssetFileService assetFileService, DocumentRenderer documentRenderer) {
        this.assetFileService = assetFileService;
        this.documentRenderer = documentRenderer;
        this.siteOrigin = documentRenderer.siteOrigin();
    }

    @Override
    public DocumentExport prepare(Document document, boolean includeResources, boolean manage) {
        // 1. 检查版本资源和当前资产状态，先于响应提交；缺失资源不能伪装成完整离线导出。
        var resources = documentRenderer.resources(document, manage);
        if (!manage) {
            resources.forEach(documentRenderer::requirePublicMedia);
        }
        if (resources.stream()
                .anyMatch(resource -> resource.status() != ResourceStatus.READY)) {
            throw new ApiException(ApiErrorCode.VALIDATION_FAILED, "存在未就绪资源，无法完整导出");
        }
        // 2. 保留正文/携带资源两种选择；只有选择携带资源且确有资源才输出 ZIP。
        boolean zipExport = includeResources && !resources.isEmpty();
        String baseFilename = manage ? safeFilename(document.title(), DEFAULT_DOCUMENT_FILENAME) : DEFAULT_DOCUMENT_FILENAME;
        var archivePaths = new LinkedHashMap<String, Long>();
        var markdownDestinations = destinations(resources, zipExport, manage, archivePaths);
        String markdown = manage ? documentRenderer.markdown(document, markdownDestinations)
                : documentRenderer.publicOutput(document, markdownDestinations, !zipExport).markdown();
        if (!zipExport) {
            return new DocumentExport(
                    baseFilename + MARKDOWN_EXTENSION,
                    MARKDOWN_CONTENT_TYPE,
                    output -> {
                        output.write(markdown.getBytes(StandardCharsets.UTF_8));
                        output.flush();
                    });
        }
        return new DocumentExport(
                baseFilename + ZIP_EXTENSION,
                ZIP_CONTENT_TYPE,
                output -> writeArchive(document, baseFilename, archivePaths, markdown, output));
    }

    private Map<String, String> destinations(java.util.List<dev.amai.portfolio.document.entity.vo.DocumentResourceVo> resources,
            boolean zipExport, boolean manage, Map<String, Long> archivePaths) {
        var markdownDestinations = new HashMap<String, String>();
        var usedFilenames = new HashSet<String>();
        for (var resource : resources) {
            if (zipExport && !manage) {
                String path = String.format(Locale.ROOT, "assets/%04d.%s", archivePaths.size() + 1,
                        extension(resource.contentType()));
                archivePaths.put(path, resource.assetId());
                markdownDestinations.put(resource.key(), path);
            } else if (zipExport) {
                String filename = uniqueFilename(resource.filename(), usedFilenames);
                archivePaths.put(RESOURCE_DIRECTORY + filename, resource.assetId());
                markdownDestinations.put(
                        resource.key(),
                        RESOURCE_DIRECTORY + URLEncoder.encode(filename, StandardCharsets.UTF_8)
                                .replace("+", "%20"));
            } else {
                // 导出在站外打开，需要绝对路径。站点来源只取部署配置，避免 Host 等请求头污染正文。
                markdownDestinations.put(resource.key(), siteOrigin + resource.resourceUrl());
            }
        }
        return markdownDestinations;
    }

    private static String extension(String mime) {
        return Map.ofEntries(Map.entry("image/jpeg", "jpg"), Map.entry("image/png", "png"),
                Map.entry("image/webp", "webp"), Map.entry("image/avif", "avif"), Map.entry("image/gif", "gif"),
                Map.entry("application/pdf", "pdf"), Map.entry("application/zip", "zip"),
                Map.entry("text/plain", "txt"), Map.entry("text/markdown", "md")).getOrDefault(mime == null ? "" : mime.trim().toLowerCase(Locale.ROOT), "bin");
    }

    private void writeArchive(Document document, String baseFilename, Map<String, Long> archivePaths,
            String markdown, OutputStream output) throws IOException {
        // 3. 正文放 ZIP 根目录；资源平铺到统一目录，逐个读取/关闭，不将文件整体载入内存。
        var zipArchive = new ExportZip(output);
        try {
            zipArchive.putNextEntry(new ZipEntry(baseFilename + MARKDOWN_EXTENSION));
            zipArchive.write(markdown.getBytes(StandardCharsets.UTF_8));
            zipArchive.closeEntry();
            byte[] buffer = new byte[IO_BUFFER_BYTES];
            for (var entry : archivePaths.entrySet()) {
                zipArchive.putNextEntry(new ZipEntry(entry.getKey()));
                try (var assetContent = assetFileService.openReady(entry.getValue())) {
                    long copied = 0;
                    int count;
                    while ((count = assetContent.input().read(buffer)) != -1) {
                        zipArchive.write(buffer, 0, count);
                        copied += count;
                    }
                    if (copied != assetContent.size()) {
                        throw new IOException("Asset length changed during export");
                    }
                }
                zipArchive.closeEntry();
            }
            // 4. 所有资源写完才完成中央目录；失败保留异常，底层响应流由容器关闭。
            zipArchive.finish();
            zipArchive.flush();
        } catch (IOException | RuntimeException failure) {
            LOG.warn(
                    "Document export interrupted, documentId={}, contentId={}, failureType={}",
                    document.id(), document.contentId(), failure.getClass().getSimpleName());
            throw failure;
        } finally {
            zipArchive.release();
        }
    }

    /** 平铺目录内大小写不同也视为冲突，保证解压到 Windows 时不互相覆盖。 */
    private String uniqueFilename(String raw, Set<String> usedFilenames) {
        String filename = safeFilename(raw, DEFAULT_ATTACHMENT_FILENAME);
        int extensionIndex = filename.lastIndexOf('.');
        String stem = extensionIndex > 0 ? filename.substring(0, extensionIndex) : filename;
        String extension = extensionIndex > 0 ? filename.substring(extensionIndex) : "";
        String candidate = filename;
        int suffix = 2;
        while (!usedFilenames.add(candidate.toLowerCase(Locale.ROOT))) {
            candidate = stem + " (" + suffix++ + ")" + extension;
        }
        return candidate;
    }

    /** 只保留安全叶子名与可读 Unicode；非法字符、目录穿越及 Windows 保留名在此统一处理。 */
    private String safeFilename(String raw, String fallback) {
        if (raw == null || raw.isBlank()) {
            return fallback;
        }
        String name = raw.replace('\\', '/');
        name = name.substring(name.lastIndexOf('/') + 1)
                .replaceAll("[\\p{Cntrl}<>:\"|?*]", "_")
                .replaceAll("[ .]+$", "");
        if (name.isBlank() || name.equals(".") || name.equals("..")) {
            return fallback;
        }
        if (name.matches("(?i)(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\\..*)?")) {
            name = "file-" + name;
        }
        return name;
    }
}
