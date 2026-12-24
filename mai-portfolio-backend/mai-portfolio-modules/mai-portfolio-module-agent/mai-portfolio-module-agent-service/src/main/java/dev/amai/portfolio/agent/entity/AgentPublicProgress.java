package dev.amai.portfolio.agent.entity;

import com.fasterxml.jackson.annotation.JsonCreator;
import io.swagger.v3.oas.annotations.media.Schema;
import java.util.regex.Pattern;
import tools.jackson.databind.JsonNode;

/** 问答活动阶段的公开提示，例如 {"kind":"tool","label":"正在检索站内文章"}。 */
@Schema(description = "问答首段正文前的公开进度", requiredProperties = {"kind", "label"})
public record AgentPublicProgress(
        @Schema(allowableValues = {"queued", "thinking", "tool"})
        String kind,

        @Schema(minLength = 2, maxLength = 24, example = "正在检索站内文章")
        String label) {

    private static final Pattern CONTROLS = Pattern.compile("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]");

    /** 校验 AI 快照或进度事件，仅允许固定公开文案。非法进度不影响原问答。 */
    @JsonCreator(mode = JsonCreator.Mode.DELEGATING)
    public static AgentPublicProgress fromJson(JsonNode progress) {
        if (!hasTextFields(progress)) {
            return null;
        }
        return create(progress.path("kind").stringValue(), progress.path("label").stringValue());
    }

    private static boolean hasTextFields(JsonNode progress) {
        if (progress == null || !progress.isObject()) {
            return false;
        }
        return progress.path("kind").isString() && progress.path("label").isString();
    }

    private static AgentPublicProgress create(String kind, String label) {
        String expected = expectedLabel(kind);
        if (expected == null) {
            return null;
        }
        String sanitized = sanitize(label);
        if (!isAllowed(sanitized, expected)) {
            return null;
        }
        return new AgentPublicProgress(kind, sanitized);
    }

    private static String expectedLabel(String kind) {
        return switch (kind) {
            case "queued" -> "正在排队等待";
            case "thinking" -> "正在思考问题";
            case "tool" -> "正在检索站内文章";
            default -> null;
        };
    }

    private static String sanitize(String label) {
        return CONTROLS.matcher(label).replaceAll("").strip();
    }

    private static boolean isAllowed(String sanitized, String expected) {
        int length = sanitized.codePointCount(0, sanitized.length());
        return length >= 2 && length <= 24 && sanitized.equals(expected);
    }
}
