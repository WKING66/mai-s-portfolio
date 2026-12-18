package dev.amai.portfolio.web.cache;

import dev.amai.portfolio.common.R;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Component;
import org.springframework.util.DigestUtils;
import tools.jackson.databind.json.JsonMapper;

/** 仅由显式公开的读入口调用，先构造当前成功投影，再交给 MVC 比较条件请求。 */
@Component
public class PublicJsonResponse {
    private final JsonMapper json;

    public PublicJsonResponse(JsonMapper json) {
        this.json = json;
    }

    public <T> ResponseEntity<R<T>> ok(T data) {
        var body = R.success(data);
        // 按完整信封生成弱标签，覆盖字段、分页与排序，且 gzip 与原始表示可共享它。
        String etag = "W/\"" + DigestUtils.md5DigestAsHex(json.writeValueAsBytes(body)) + "\"";
        return ResponseEntity.ok().header(HttpHeaders.CACHE_CONTROL, "public, no-cache")
                .eTag(etag).body(body);
    }
}
