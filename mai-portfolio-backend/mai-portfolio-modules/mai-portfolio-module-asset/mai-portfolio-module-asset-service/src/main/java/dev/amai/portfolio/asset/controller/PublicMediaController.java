package dev.amai.portfolio.asset.controller;

import dev.amai.portfolio.asset.component.MediaPathFactory;
import dev.amai.portfolio.asset.component.MediaResponseWriter;
import dev.amai.portfolio.asset.mapper.MediaAssetMapper;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.Parameter;
import io.swagger.v3.oas.annotations.enums.ParameterIn;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class PublicMediaController {
    private final MediaPathFactory paths;
    private final MediaAssetMapper assets;
    private final MediaResponseWriter writer;

    public PublicMediaController(MediaPathFactory paths, MediaAssetMapper assets, MediaResponseWriter writer) {
        this.paths = paths;
        this.assets = assets;
        this.writer = writer;
    }

    @GetMapping(MediaPathFactory.PUBLIC_PREFIX + "/{id}/{tag}")
    @Operation(summary = "读取公开媒体",
            description = "GET 返回整对象，HEAD 仅返回响应头。校验码和当前公开引用均有效才读取文件，其他路径返回空体 404。",
            parameters = {
                @Parameter(name = "id", in = ParameterIn.PATH, required = true, description = "正十进制资产 ID"),
                @Parameter(name = "tag", in = ParameterIn.PATH, required = true, description = "公开路径校验码")
            })
    public void read(HttpServletRequest request, HttpServletResponse response) throws IOException {
        // MVC 匹配时会解码路径，资格检查使用请求原始拼写，防止不同路径指向同一缓存对象。
        var id = paths.publicId(request.getRequestURI().substring(request.getContextPath().length()));
        if (request.getQueryString() != null || id.isEmpty() || !assets.isPublic(id.getAsLong())) {
            writer.publicNotFound(response);
            return;
        }
        writer.write(id.getAsLong(), null, request, response);
    }

    @GetMapping(MediaPathFactory.PUBLIC_PREFIX + "/**")
    @Operation(summary = "拒绝非规范公开媒体路径", hidden = true)
    public void invalidPath(HttpServletResponse response) {
        writer.publicNotFound(response);
    }

    @ExceptionHandler(IOException.class)
    void abortStream(IOException failure) throws IOException {
        // 写流组件已处理未提交的失败。已提交时让容器结束不完整传输。
        throw failure;
    }
}
