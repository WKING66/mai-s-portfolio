package dev.amai.portfolio.asset.component;

import dev.amai.portfolio.asset.api.AssetView;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.OptionalLong;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/** 公私路径共用资产主键；历史对象键只在服务端用于读取实际文件。 */
@Component
public class MediaPathFactory {
    public static final String PUBLIC_PREFIX = "/api/v1/media/public";
    public static final String PRIVATE_PREFIX = "/api/v1/media/private";

    private static final Pattern PUBLIC_PATH =
            Pattern.compile(PUBLIC_PREFIX + "/([1-9][0-9]{0,18})/([0-9a-f]{32})");
    private static final Pattern PRIVATE_PATH =
            Pattern.compile(PRIVATE_PREFIX + "/([1-9][0-9]{0,18})");
    private static final Pattern SECRET_FORMAT = Pattern.compile("[0-9a-f]{64}");
    private static final HexFormat HEX = HexFormat.of();
    private static final String ALGORITHM = "HmacSHA256";
    private final SecretKeySpec key;

    public MediaPathFactory(@Value("${portfolio.media.path-secret}") String secret) {
        if (!SECRET_FORMAT.matcher(secret).matches()) {
            throw new IllegalArgumentException("MEDIA_PATH_SECRET must contain 32 bytes in lowercase hex");
        }
        key = new SecretKeySpec(HEX.parseHex(secret), ALGORITHM);
    }

    public String path(long id, AssetView view) {
        return switch (view) {
            case PUBLIC -> PUBLIC_PREFIX + "/" + id + "/" + tag(id);
            case PRIVATE -> PRIVATE_PREFIX + "/" + id;
        };
    }

    public OptionalLong publicId(String rawPath) {
        // 原始请求路径只接受唯一拼写，再核对固定长度的校验码，避免非法键触发数据库读。
        var match = PUBLIC_PATH.matcher(rawPath);
        if (!match.matches()) {
            return OptionalLong.empty();
        }
        OptionalLong id = parseId(match.group(1));
        if (id.isEmpty() || !MessageDigest.isEqual(
                HEX.parseHex(tag(id.getAsLong())), HEX.parseHex(match.group(2)))) {
            return OptionalLong.empty();
        }
        return id;
    }

    public OptionalLong privateId(String rawPath) {
        var match = PRIVATE_PATH.matcher(rawPath);
        return match.matches() ? parseId(match.group(1)) : OptionalLong.empty();
    }

    private OptionalLong parseId(String digits) {
        try {
            return OptionalLong.of(Long.parseLong(digits));
        } catch (NumberFormatException overflow) {
            return OptionalLong.empty();
        }
    }

    private String tag(long id) {
        // Mac 实例不共享，避免并发请求复用可变摘要状态。
        try {
            Mac mac = Mac.getInstance(ALGORITHM);
            mac.init(key);
            byte[] digest = mac.doFinal(("media-v1/" + id).getBytes(StandardCharsets.UTF_8));
            return HEX.formatHex(digest, 0, 16);
        } catch (GeneralSecurityException error) {
            throw new IllegalStateException("Media path HMAC unavailable", error);
        }
    }
}
