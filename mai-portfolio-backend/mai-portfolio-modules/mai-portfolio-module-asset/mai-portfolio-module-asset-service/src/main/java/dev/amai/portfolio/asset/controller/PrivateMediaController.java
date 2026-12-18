package dev.amai.portfolio.asset.controller;

import cn.dev33.satoken.annotation.SaCheckLogin;
import dev.amai.portfolio.asset.component.MediaPathFactory;
import dev.amai.portfolio.asset.component.MediaResponseWriter;
import dev.amai.portfolio.asset.service.AssetService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.Parameter;
import io.swagger.v3.oas.annotations.enums.ParameterIn;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import org.springframework.http.HttpHeaders;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.context.request.ServletWebRequest;

@SaCheckLogin
@RestController
public class PrivateMediaController {
    private final MediaPathFactory paths;
    private final AssetService assets;
    private final MediaResponseWriter writer;

    public PrivateMediaController(MediaPathFactory paths, AssetService assets, MediaResponseWriter writer) {
        this.paths = paths;
        this.assets = assets;
        this.writer = writer;
    }

    @GetMapping(MediaPathFactory.PRIVATE_PREFIX + "/{id}")
    @Operation(summary = "读取私有媒体",
            description = "仅上传者或 OWNER 可用。GET 返回整对象，HEAD 仅返回响应头；条件请求须先通过资产授权。",
            parameters = @Parameter(name = "id", in = ParameterIn.PATH, required = true, description = "正十进制资产 ID"))
    public void read(HttpServletRequest request, HttpServletResponse response) throws IOException {
        var id = paths.privateId(request.getRequestURI().substring(request.getContextPath().length()));
        if (id.isEmpty()) {
            response.setStatus(HttpServletResponse.SC_NOT_FOUND);
            return;
        }

        // READY 资产不可覆盖，ID 可作 ETag；在比较请求头之前完成上传者或 OWNER 校验。
        long assetId = id.getAsLong();
        assets.requireReadable(assetId);
        String etag = "\"media-" + assetId + "\"";
        if (new ServletWebRequest(request, response).checkNotModified(etag)) {
            if (response.getStatus() == HttpServletResponse.SC_NOT_MODIFIED) {
                response.setHeader(HttpHeaders.CACHE_CONTROL, MediaResponseWriter.PRIVATE_CACHE);
            }
            return;
        }
        response.setHeader(HttpHeaders.ETAG, null);
        writer.write(assetId, etag, request, response);
    }

    @ExceptionHandler(IOException.class)
    void abortStream(IOException failure) throws IOException {
        // 不能让全局 JSON 异常处理器写入已经提交的文件响应。
        throw failure;
    }
}
