package dev.amai.portfolio.agent.component;

import static dev.amai.portfolio.agent.entity.AgentMatchRule.CONTAINS;
import static dev.amai.portfolio.agent.entity.AgentMatchRule.FAQ_ALIAS;
import static dev.amai.portfolio.agent.entity.AgentMatchRule.WORD;
import static org.assertj.core.api.Assertions.assertThat;

import dev.amai.portfolio.agent.entity.AgentMatchRule;
import dev.amai.portfolio.agent.enums.AgentResponseKind;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class AgentProtectionSnapshotTest {
    @Test
    void normalizesWidthCaseInvisibleCharactersAndUnicodeWhitespace() {
        assertThat(AgentProtectionSnapshot.normalize(" \u200bＡL\u200cP\u200dHA\u2060\uFEFF\u0085\tＰＨＲＡＳＥ\u2007"))
                .isEqualTo("alpha phrase");
        assertThat(AgentProtectionSnapshot.validPhrase(CONTAINS, "alpha\u0007 phrase")).isFalse();
        assertThat(AgentProtectionSnapshot.validPhrase(CONTAINS, "a")).isFalse();
        assertThat(AgentProtectionSnapshot.validPhrase(CONTAINS, "sampleword")).isFalse();
        assertThat(AgentProtectionSnapshot.validPhrase(CONTAINS, "😀😀")).isTrue();
        assertThat(AgentProtectionSnapshot.validPhrase(CONTAINS, "alpha phrase")).isTrue();
        assertThat(AgentProtectionSnapshot.validPhrase(WORD, "sampleword")).isTrue();
        assertThat(AgentProtectionSnapshot.validPhrase(WORD, "alpha phrase")).isFalse();
        assertThat(AgentProtectionSnapshot.validPhrase(FAQ_ALIAS, "😀".repeat(80))).isTrue();
        assertThat(AgentProtectionSnapshot.validPhrase(FAQ_ALIAS, "😀".repeat(81))).isFalse();
        assertThat(AgentProtectionSnapshot.validPhrase(WORD, "x".repeat(121))).isFalse();
    }

    @ParameterizedTest
    @ValueSource(strings = {"\u0007sampleword", "\u0000alpha phrase", "alpha phrase\u001F"})
    void rejectsNonWhitespaceControlsAtRuleBoundaries(String phrase) {
        assertThat(AgentProtectionSnapshot.validPhrase(FAQ_ALIAS, AgentProtectionSnapshot.normalize(phrase)))
                .isFalse();
    }

    @Test
    void checksEveryWordOccurrenceAndStopsAtAsciiBoundaries() {
        var snapshot = new AgentProtectionSnapshot("拒答范例", "离线文案",
                List.of(new AgentProtectionSnapshot.Block(WORD, "sampleword")), Map.of());
        assertThat(snapshot.match("xsAmpleword sampleword_1", null)).isNull();
        assertThat(snapshot.match("sampleword1 / 中文ＳＡＭＰＬＥＷＯＲＤ。", null))
                .isEqualTo(new AgentProtectionSnapshot.Match(AgentResponseKind.BLOCKLIST, "拒答范例"));
        assertThat(snapshot.match("普通问题", "sampleword")).isNull();
    }

    @Test
    void ordersBlocksAndPrioritizesThemOverExactFaq() {
        List<AgentProtectionSnapshot.Block> blocks = AgentProtectionSnapshot.enabledBlocks(List.of(
                rule(1, CONTAINS, "beta phrase", 5, true),
                rule(4, WORD, "demo", 5, true),
                rule(3, WORD, "sampleword", 5, true),
                rule(5, CONTAINS, "alpha phrase", 1, true),
                rule(6, WORD, "disabled", 0, false),
                rule(7, FAQ_ALIAS, "faq", 0, true)));
        assertThat(blocks).extracting(AgentProtectionSnapshot.Block::phrase)
                .containsExactly("alpha phrase", "sampleword", "demo", "beta phrase");
        var snapshot = new AgentProtectionSnapshot("拒答范例", "离线文案", blocks,
                Map.of("sampleword", "不会展示", "faq", "FAQ 正文", "x".repeat(81), "不会展示"));
        assertThat(snapshot.match("sampleword", null).kind()).isEqualTo(AgentResponseKind.BLOCKLIST);
        assertThat(snapshot.match("  ＦＡＱ  ", null))
                .isEqualTo(new AgentProtectionSnapshot.Match(AgentResponseKind.FAQ, "FAQ 正文"));
        assertThat(snapshot.match("faq extra", null)).isNull();
        assertThat(snapshot.match("faq", "引用片段")).isNull();
        assertThat(snapshot.match("x".repeat(81), null)).isNull();
    }

    private static AgentMatchRule rule(long id, int mode, String phrase, int priority, boolean enabled) {
        var rule = new AgentMatchRule();
        rule.setId(id);
        rule.setMode(mode);
        rule.setPhrase(phrase);
        rule.setPriority(priority);
        rule.setEnabled(enabled);
        return rule;
    }
}
