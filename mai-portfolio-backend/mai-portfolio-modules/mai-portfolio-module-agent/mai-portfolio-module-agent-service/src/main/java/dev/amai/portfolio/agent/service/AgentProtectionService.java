package dev.amai.portfolio.agent.service;

import static dev.amai.portfolio.agent.component.AgentProtectionSnapshot.DEFAULT_OFFLINE_TEXT;
import static dev.amai.portfolio.agent.component.AgentProtectionSnapshot.OFFLINE_KEY;
import static dev.amai.portfolio.agent.component.AgentProtectionSnapshot.REFUSAL_KEY;
import static dev.amai.portfolio.agent.entity.AgentMatchRule.CONTAINS;
import static dev.amai.portfolio.agent.entity.AgentMatchRule.FAQ_ALIAS;
import static dev.amai.portfolio.agent.entity.AgentMatchRule.WORD;
import static dev.amai.portfolio.agent.entity.SiteStaticTemplate.FAQ;
import static dev.amai.portfolio.agent.entity.SiteStaticTemplate.SYSTEM_TEMPLATE;

import com.baomidou.mybatisplus.core.toolkit.Wrappers;
import dev.amai.portfolio.agent.component.AgentProtectionSnapshot;
import dev.amai.portfolio.agent.entity.AgentMatchRule;
import dev.amai.portfolio.agent.entity.SiteStaticTemplate;
import dev.amai.portfolio.agent.mapper.AgentMatchRuleMapper;
import dev.amai.portfolio.agent.mapper.SiteStaticTemplateMapper;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import jakarta.annotation.PostConstruct;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Supplier;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.springframework.boot.sql.init.dependency.DependsOnDatabaseInitialization;
import org.springframework.dao.DataAccessException;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

/** 管理静态回复配置，并在事务提交后发布用于访客匹配的完整快照。 */
@Service
@DependsOnDatabaseInitialization
public class AgentProtectionService {
    private static final int MAX_FAQ = 128;
    private static final int MAX_RULES = 512;
    private static final int MAX_ALIASES = 16;
    private static final int DEFAULT_PRIORITY = 100;
    private static final Pattern KEY = Pattern.compile("[a-z][a-z0-9_-]{0,63}");
    private static final Pattern NON_WHITESPACE = Pattern.compile("\\S", Pattern.UNICODE_CHARACTER_CLASS);

    private final SiteStaticTemplateMapper siteStaticTemplateMapper;

    private final AgentMatchRuleMapper agentMatchRuleMapper;

    private final TransactionTemplate writeTransaction;

    private final ReentrantLock writes = new ReentrantLock();

    private final AtomicReference<AgentProtectionSnapshot> snapshot = new AtomicReference<>();

    public AgentProtectionService(SiteStaticTemplateMapper siteStaticTemplateMapper,
            AgentMatchRuleMapper agentMatchRuleMapper, TransactionTemplate transactionTemplate) {
        this.siteStaticTemplateMapper = siteStaticTemplateMapper;
        this.agentMatchRuleMapper = agentMatchRuleMapper;
        this.writeTransaction = new TransactionTemplate(transactionTemplate.getTransactionManager());
        this.writeTransaction.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
    }

    @PostConstruct
    void initialize() {
        snapshot.set(loadSnapshot());
    }

    /** 单次读取已提交规则，不为访客请求执行规则 SQL。 */
    public AgentProtectionSnapshot.Match match(String question, String quote) {
        AgentProtectionSnapshot current = snapshot.get();
        if (current == null) {
            throw missingTemplates();
        }
        return current.match(question, quote);
    }

    public String offlineText() {
        AgentProtectionSnapshot current = snapshot.get();
        return current == null ? DEFAULT_OFFLINE_TEXT : current.offlineText();
    }

    /** 读取系统模板与 FAQ。包括停用的 FAQ 和别名，以供管理端编辑。 */
    public List<TemplateView> templates() {
        Map<Long, List<AgentMatchRule>> aliases = aliasesByTemplate(rules());
        return templateRows().stream()
                .map(row -> templateView(row, aliases.getOrDefault(row.getId(), List.of())))
                .toList();
    }

    public TemplateView template(long id) {
        return templateView(requireTemplate(id), rulesFor(id));
    }

    /** 新建或更新模板，同步其全部未删除的别名。 */
    public TemplateView saveTemplate(Long id, TemplateInput input) {
        return write(() -> {
            SiteStaticTemplate row = id == null ? new SiteStaticTemplate() : requireTemplate(id);
            if (row.getKind() == SYSTEM_TEMPLATE) {
                updateSystemTemplate(row, input);
                return templateView(row, List.of());
            }
            return saveFaq(row, input);
        });
    }

    private void updateSystemTemplate(SiteStaticTemplate row, TemplateInput input) {
        if ((input.kind() != null && input.kind() != TemplateKind.SYSTEM_TEMPLATE)
                || (input.templateKey() != null && !row.getTemplateKey().equals(input.templateKey()))
                || Boolean.FALSE.equals(input.enabled())
                || (input.aliases() != null && !input.aliases().isEmpty())) {
            throw invalid("系统模板只允许修改正文。");
        }
        row.setAnswer(requireAnswer(input.answer(), 400));
        siteStaticTemplateMapper.updateById(row);
    }

    private TemplateView saveFaq(SiteStaticTemplate row, TemplateInput input) {
        String key = input.templateKey();
        if ((input.kind() != null && input.kind() != TemplateKind.FAQ) || key == null
                || !KEY.matcher(key).matches() || key.startsWith("system_") || input.enabled() == null
                || input.aliases() == null || input.aliases().size() > MAX_ALIASES) {
            throw invalid("请检查 FAQ 模板键、启用状态和别名数量。");
        }
        Map<String, Boolean> aliases = normalizeAliases(input.aliases());
        if (input.enabled() && !aliases.containsValue(true)) {
            throw invalid("启用 FAQ 至少需要一个启用的别名。");
        }
        row.setKind(FAQ);
        row.setTemplateKey(key);
        row.setAnswer(requireAnswer(input.answer(), 2000));
        row.setEnabled(input.enabled());
        if (row.getId() == null) {
            siteStaticTemplateMapper.insert(row);
        } else {
            siteStaticTemplateMapper.updateById(row);
        }
        synchronizeAliases(row.getId(), aliases);
        return templateView(row, rulesFor(row.getId()));
    }

    private static Map<String, Boolean> normalizeAliases(List<AliasInput> inputs) {
        Map<String, Boolean> aliases = new LinkedHashMap<>();
        for (AliasInput alias : inputs) {
            if (alias == null || alias.enabled() == null) {
                throw invalid("请检查 FAQ 别名的启用状态。");
            }
            String phrase = requirePhrase(FAQ_ALIAS, alias.phrase());
            if (aliases.putIfAbsent(phrase, alias.enabled()) != null) {
                throw conflict();
            }
        }
        return aliases;
    }

    private void synchronizeAliases(long templateId, Map<String, Boolean> aliases) {
        for (AgentMatchRule rule : rulesFor(templateId)) {
            Boolean enabled = aliases.remove(rule.getPhrase());
            if (enabled == null) {
                rule.setDeleted(true);
            } else {
                rule.setEnabled(enabled);
            }
            agentMatchRuleMapper.updateById(rule);
        }
        for (Map.Entry<String, Boolean> alias : aliases.entrySet()) {
            AgentMatchRule rule = new AgentMatchRule();
            rule.setMode(FAQ_ALIAS);
            rule.setPhrase(alias.getKey());
            rule.setTemplateId(templateId);
            rule.setPriority(DEFAULT_PRIORITY);
            rule.setEnabled(alias.getValue());
            agentMatchRuleMapper.insert(rule);
        }
    }

    /** 幂等软删除 FAQ 和关联别名；系统模板始终保留。 */
    public void deleteTemplate(long id) {
        write(() -> {
            SiteStaticTemplate row = siteStaticTemplateMapper.selectById(id);
            if (row == null || row.isDeleted()) {
                return null;
            }
            if (row.getKind() == SYSTEM_TEMPLATE) {
                throw new ApiException(ApiErrorCode.DATA_CONFLICT, "系统模板不可删除。");
            }
            row.setDeleted(true);
            siteStaticTemplateMapper.updateById(row);
            agentMatchRuleMapper.update(Wrappers.lambdaUpdate(AgentMatchRule.class)
                    .set(AgentMatchRule::isDeleted, true)
                    .eq(AgentMatchRule::getTemplateId, id)
                    .eq(AgentMatchRule::isDeleted, false));
            return null;
        });
    }

    public List<BlockView> blocks() {
        return rules().stream()
                .filter(rule -> rule.getMode() != FAQ_ALIAS)
                .map(AgentProtectionService::blockView)
                .toList();
    }

    public BlockView block(long id) {
        return blockView(requireBlock(id));
    }

    /** 以同一归一化规则保存子串或单词黑名单，校验失败不回显输入。 */
    public BlockView saveBlock(Long id, BlockInput input) {
        if (input.mode() == null || (input.mode() != CONTAINS && input.mode() != WORD)
                || input.priority() == null || input.priority() < 0 || input.priority() > 999
                || input.enabled() == null) {
            throw invalid("请检查黑名单模式、优先级和启用状态。");
        }
        String phrase = requirePhrase(input.mode(), input.phrase());
        return write(() -> {
            AgentMatchRule row = id == null ? new AgentMatchRule() : requireBlock(id);
            row.setMode(input.mode());
            row.setPhrase(phrase);
            row.setPriority(input.priority());
            row.setEnabled(input.enabled());
            if (id == null) {
                agentMatchRuleMapper.insert(row);
            } else {
                agentMatchRuleMapper.updateById(row);
            }
            return blockView(row);
        });
    }

    /** 幂等软删除黑名单规则，不允许通过此入口修改 FAQ 别名。 */
    public void deleteBlock(long id) {
        write(() -> {
            AgentMatchRule row = agentMatchRuleMapper.selectById(id);
            if (row != null && !row.isDeleted() && row.getMode() != FAQ_ALIAS) {
                row.setDeleted(true);
                agentMatchRuleMapper.updateById(row);
            }
            return null;
        });
    }

    private <T> T write(Supplier<T> operation) {
        writes.lock();
        try {
            // 在事务内校验候选配置，校验失败可回滚；execute 返回时提交完成，才发布给访客。
            Change<T> change = writeTransaction.execute(transaction -> new Change<>(operation.get(), loadSnapshot()));
            snapshot.set(change.snapshot());
            return change.result();
        } catch (DuplicateKeyException error) {
            throw conflict();
        } catch (DataIntegrityViolationException error) {
            throw invalid("配置未满足存储约束。");
        } catch (DataAccessException error) {
            // 数据库异常可能包含规则值；不把原始异常交给 Web 日志。
            throw new ApiException(ApiErrorCode.AGENT_UNAVAILABLE, "暂时无法保存 AI 向导配置。");
        } finally {
            writes.unlock();
        }
    }

    private AgentProtectionSnapshot loadSnapshot() {
        List<SiteStaticTemplate> templates = templateRows();
        List<AgentMatchRule> rules = rules();
        long faqCount = templates.stream()
                .filter(row -> row.getKind() == FAQ)
                .count();
        if (faqCount > MAX_FAQ || rules.size() > MAX_RULES) {
            throw new ApiException(ApiErrorCode.DATA_CONFLICT, "静态 FAQ 或匹配规则已达容量上限。");
        }
        Map<String, String> system = new HashMap<>();
        Map<String, String> faq = new HashMap<>();
        Map<Long, List<AgentMatchRule>> aliases = aliasesByTemplate(rules);
        for (SiteStaticTemplate row : templates) {
            if (row.getKind() == SYSTEM_TEMPLATE) {
                system.put(row.getTemplateKey(), row.getAnswer());
            } else {
                addFaq(row, aliases.remove(row.getId()), faq);
            }
        }
        if (!system.containsKey(REFUSAL_KEY) || !system.containsKey(OFFLINE_KEY)) {
            throw missingTemplates();
        }
        if (!aliases.isEmpty()) {
            throw invalid("FAQ 别名缺少所属模板。");
        }
        return new AgentProtectionSnapshot(system.get(REFUSAL_KEY), system.get(OFFLINE_KEY),
                AgentProtectionSnapshot.enabledBlocks(rules), faq);
    }

    private static void addFaq(SiteStaticTemplate row, List<AgentMatchRule> aliases, Map<String, String> faq) {
        List<AgentMatchRule> assigned = aliases == null ? List.of() : aliases;
        if (assigned.size() > MAX_ALIASES) {
            throw invalid("FAQ 的别名数量超限。");
        }
        if (!row.isEnabled()) {
            return;
        }
        boolean found = false;
        for (AgentMatchRule rule : assigned) {
            if (rule.isEnabled()) {
                faq.put(rule.getPhrase(), row.getAnswer());
                found = true;
            }
        }
        if (!found) {
            throw invalid("启用 FAQ 至少需要一个启用的别名。");
        }
    }

    private List<SiteStaticTemplate> templateRows() {
        return siteStaticTemplateMapper.selectList(Wrappers.lambdaQuery(SiteStaticTemplate.class)
                .eq(SiteStaticTemplate::isDeleted, false)
                .orderByDesc(SiteStaticTemplate::getKind)
                .orderByAsc(SiteStaticTemplate::getId));
    }

    private List<AgentMatchRule> rules() {
        return agentMatchRuleMapper.selectList(Wrappers.lambdaQuery(AgentMatchRule.class)
                .eq(AgentMatchRule::isDeleted, false)
                .orderByAsc(AgentMatchRule::getId));
    }

    private List<AgentMatchRule> rulesFor(long id) {
        return agentMatchRuleMapper.selectList(Wrappers.lambdaQuery(AgentMatchRule.class)
                .eq(AgentMatchRule::isDeleted, false)
                .eq(AgentMatchRule::getTemplateId, id)
                .orderByAsc(AgentMatchRule::getId));
    }

    private static Map<Long, List<AgentMatchRule>> aliasesByTemplate(List<AgentMatchRule> rules) {
        return rules.stream()
                .filter(rule -> rule.getMode() == FAQ_ALIAS)
                .collect(Collectors.groupingBy(AgentMatchRule::getTemplateId));
    }

    private SiteStaticTemplate requireTemplate(long id) {
        SiteStaticTemplate row = siteStaticTemplateMapper.selectById(id);
        if (row == null || row.isDeleted()) {
            throw new ApiException(ApiErrorCode.NOT_FOUND, "静态模板不存在。");
        }
        return row;
    }

    private AgentMatchRule requireBlock(long id) {
        AgentMatchRule row = agentMatchRuleMapper.selectById(id);
        if (row == null || row.isDeleted() || row.getMode() == FAQ_ALIAS) {
            throw new ApiException(ApiErrorCode.NOT_FOUND, "黑名单规则不存在。");
        }
        return row;
    }

    private static TemplateView templateView(SiteStaticTemplate row, List<AgentMatchRule> aliases) {
        List<AliasInput> values = aliases.stream()
                .map(rule -> new AliasInput(rule.getPhrase(), rule.isEnabled()))
                .toList();
        TemplateKind kind = row.getKind() == SYSTEM_TEMPLATE ? TemplateKind.SYSTEM_TEMPLATE : TemplateKind.FAQ;
        return new TemplateView(row.getId(), kind, row.getTemplateKey(), row.getAnswer(), row.isEnabled(), values);
    }

    private static BlockView blockView(AgentMatchRule row) {
        return new BlockView(row.getId(), row.getMode(), row.getPhrase(), row.getPriority(), row.isEnabled());
    }

    private static String requirePhrase(int mode, String input) {
        String phrase = input == null ? "" : AgentProtectionSnapshot.normalize(input);
        if (!AgentProtectionSnapshot.validPhrase(mode, phrase)) {
            throw invalid("匹配短语为空、超长或不符合所选模式。");
        }
        return phrase;
    }

    private static String requireAnswer(String answer, int limit) {
        if (answer == null || answer.codePointCount(0, answer.length()) > limit
                || !NON_WHITESPACE.matcher(answer).find() || answer.indexOf('\0') >= 0) {
            throw invalid("请填写非空且符合长度限制的模板正文。");
        }
        return answer;
    }

    private static ApiException invalid(String message) {
        return new ApiException(ApiErrorCode.VALIDATION_FAILED, message);
    }

    private static ApiException conflict() {
        return new ApiException(ApiErrorCode.DATA_CONFLICT, "模板键或规则已存在。");
    }

    private static ApiException missingTemplates() {
        return new ApiException(ApiErrorCode.AGENT_UNAVAILABLE, "AI 向导缺少系统模板。");
    }

    public enum TemplateKind {
        FAQ, SYSTEM_TEMPLATE
    }

    public record AliasInput(
            String phrase,

            Boolean enabled) {}

    public record TemplateInput(
            TemplateKind kind,

            String templateKey,

            String answer,

            Boolean enabled,

            List<AliasInput> aliases) {}

    public record TemplateView(
            long id,

            TemplateKind kind,

            String templateKey,

            String answer,

            boolean enabled,

            List<AliasInput> aliases) {}

    public record BlockInput(
            Integer mode,

            String phrase,

            Integer priority,

            Boolean enabled) {}

    public record BlockView(
            long id,

            int mode,

            String phrase,

            int priority,

            boolean enabled) {}

    private record Change<T>(
            T result,

            AgentProtectionSnapshot snapshot) {}
}
