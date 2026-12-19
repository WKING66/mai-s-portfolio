package dev.amai.portfolio.asset.component;

import dev.amai.portfolio.asset.api.AssetFileContent;
import dev.amai.portfolio.asset.api.AssetFileService;
import dev.amai.portfolio.asset.api.AssetType;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;

/** 授权之后写整对象响应，单个缓冲区随请求释放，禁止按客户端 Range 切片。 */
@Component
public class MediaResponseWriter {
    private final boolean direct;
    public static final String PRIVATE_CACHE = "private, max-age=86400";

    private static final String ACCEL_EXPIRES = "X-Accel-Expires";
    private static final String NO_STORE = "no-store";
    private static final int BUFFER_BYTES = 8192;
    private static final Logger LOG = LoggerFactory.getLogger(MediaResponseWriter.class);
    private final AssetFileService files;

    public MediaResponseWriter(AssetFileService files, @Value("${MEDIA_DELIVERY_MODE:proxy}") String mode) {
        direct = switch (mode) {
            case "proxy" -> false;
            case "direct" -> true;
            default -> throw new IllegalArgumentException("Invalid MEDIA_DELIVERY_MODE");
        };
        this.files = files;
    }

    public void write(long id, String privateEtag, HttpServletRequest request,
            HttpServletResponse response) throws IOException {
        response.setHeader(HttpHeaders.CACHE_CONTROL, NO_STORE);
        // 两条入口均先完成授权。临时签名只用于本次跳转，禁止网关复用。
        // OSS 的 GET 签名不能用于 HEAD，探测请求沿用不传输响应体的代理分支。
        if (direct && !"HEAD".equals(request.getMethod())) {
            response.setHeader(HttpHeaders.LOCATION, files.signedUrl(id));
            response.setStatus(HttpServletResponse.SC_FOUND);
            return;
        }
        stream(id, privateEtag, request, response);
    }

    private void stream(long id, String privateEtag, HttpServletRequest request,
            HttpServletResponse response) throws IOException {
        // 打开对象并核对长度之后才写成功头。HEAD 共用此检查，但不读取对象内容。
        boolean publiclyReadable = privateEtag == null;
        AssetFileContent content;
        try {
            content = files.openReady(id);
        } catch (ApiException failure) {
            if (publiclyReadable && failure.code() == ApiErrorCode.NOT_FOUND) {
                publicNotFound(response);
                return;
            }
            throw failure;
        }
        try (content) {
            successHeaders(response, privateEtag, content);
            if (!"HEAD".equals(request.getMethod())) {
                copyExactly(content.input(), response.getOutputStream(), content.size());
            }
        } catch (IOException failure) {
            LOG.warn("Media stream interrupted, assetId={}, failureType={}", id, failure.getClass().getSimpleName());
            if (response.isCommitted()) {
                // 已发出的 Content-Length 保持不变，交给容器中止传输，不能追加 JSON 错误体。
                throw failure;
            }
            response.reset();
            response.setHeader(HttpHeaders.CACHE_CONTROL, NO_STORE);
            response.setStatus(HttpServletResponse.SC_INTERNAL_SERVER_ERROR);
        }
    }

    public void publicNotFound(HttpServletResponse response) {
        response.setStatus(HttpServletResponse.SC_NOT_FOUND);
        response.setHeader(HttpHeaders.CACHE_CONTROL, NO_STORE);
        response.setContentLength(0);
    }

    private void successHeaders(HttpServletResponse response, String privateEtag, AssetFileContent content) {
        String mime = MediaType.parseMediaType(content.contentType()).toString();
        boolean inline = content.type() == AssetType.IMAGE
                && (MediaType.IMAGE_PNG_VALUE.equals(mime) || MediaType.IMAGE_JPEG_VALUE.equals(mime));
        String disposition = (inline ? ContentDisposition.inline() : ContentDisposition.attachment())
                .filename(safeFilename(content.filename()), StandardCharsets.UTF_8)
                .build().toString();

        response.setContentType(mime);
        response.setContentLengthLong(content.size());
        response.setHeader(HttpHeaders.CONTENT_DISPOSITION, disposition);
        response.setHeader(HttpHeaders.ACCEPT_RANGES, "none");
        response.setHeader("X-Content-Type-Options", "nosniff");
        if (privateEtag == null) {
            response.setHeader(HttpHeaders.CACHE_CONTROL, "public, max-age=604800, s-maxage=2592000");
            response.setHeader(ACCEL_EXPIRES, "2592000");
        } else {
            response.setHeader(HttpHeaders.CACHE_CONTROL, PRIVATE_CACHE);
            response.setHeader(HttpHeaders.ETAG, privateEtag);
            response.setHeader("X-Accel-Buffering", "no");
        }
    }

    private String safeFilename(String raw) {
        String name = raw == null ? "" : raw.replace((char) 92, '/');
        name = name.substring(name.lastIndexOf('/') + 1)
                .replaceAll("[\\p{Cntrl}]", "_").strip();
        return name.isEmpty() || name.equals(".") || name.equals("..") ? "attachment" : name;
    }

    private void copyExactly(InputStream input, OutputStream output, long size) throws IOException {
        byte[] buffer = new byte[BUFFER_BYTES];
        long remaining = size;
        while (remaining > 0) {
            int count = input.readNBytes(buffer, 0, (int) Math.min(remaining, buffer.length));
            if (count == 0) {
                throw new IOException("Media stream shorter than metadata");
            }
            remaining -= count;
            // 最后一段留到读到 EOF 再写，避免超长响应被当作完整成功体缓存。
            if (remaining == 0 && input.read() != -1) {
                throw new IOException("Media stream longer than metadata");
            }
            output.write(buffer, 0, count);
        }
    }
}
