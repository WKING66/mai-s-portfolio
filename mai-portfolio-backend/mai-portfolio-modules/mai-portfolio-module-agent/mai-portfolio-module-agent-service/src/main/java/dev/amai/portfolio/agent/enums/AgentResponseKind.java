package dev.amai.portfolio.agent.enums;

import com.baomidou.mybatisplus.annotation.EnumValue;
import lombok.Getter;
import lombok.RequiredArgsConstructor;

/** 区分模型执行和由网站直接完成的两类回复。 */
@Getter
@RequiredArgsConstructor
public enum AgentResponseKind {
    MODEL(0),
    BLOCKLIST(1),
    FAQ(2);

    @EnumValue
    private final int code;
}
