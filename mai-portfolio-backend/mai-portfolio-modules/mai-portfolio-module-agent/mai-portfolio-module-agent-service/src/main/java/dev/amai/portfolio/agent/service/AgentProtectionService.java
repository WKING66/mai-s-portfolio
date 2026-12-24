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

/**
 * 管理 AI 向导的系统文案、静态 FAQ 和黑名单。
 *
 * 写入在单实例内串行执行，候选配置在独立事务中通过校验并提交后才发布不可变的访客匹配快照。
 */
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

    /**
     * 先以提问匹配黑名单，再对无摘录的提问匹配 FAQ。
     * 未命中返回 null，快照尚未就绪时报 AGENT_UNAVAILABLE（503）。
     */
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

    public List<TemplateView> templates() {
        Map<Long, List<AgentMatchRule>> aliases = aliasesByTemplate(rules());
        return templateRows().stream()
                .map(row -> templateView(row, aliases.getOrDefault(row.getId(), List.of())))
                .toList();
    }

    public TemplateView template(long id) {
        return templateView(requireTemplate(id), rulesFor(id));
    }

    /**
     * id 为空时仅可创建 FAQ。更新 FAQ 时全量替换别名，软删除请求中省略的已有别名。
     * system_refusal 和 system_offline 仅可修改 answer。
     *
     * <p>容量包含停用项，每个 FAQ 最多 16 条别名，全站最多 128 条 FAQ 和 512 条匹配规则。
     * 字段非法报 422，目标模板缺失报 404，重复键、归一化后重复别名或超出全站容量报 409，
     * 数据访问失败或缺少系统模板报 503。
     */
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
        // 1. 校验 FAQ 键格式（禁止占用 system_ 前缀）、启用状态与别名数量上限，并标准化别名。
        String key = input.templateKey();
        validateFaq(input, key);
        Map<String, Boolean> aliases = normalizeAliases(input.aliases());
        if (input.enabled() && !aliases.containsValue(true)) {
            throw invalid("启用 FAQ 至少需要一个启用的别名。");
        }
        // 2. 落库模板主行并同步增删改对应别名规则，由外层 write 事务重建生效快照。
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

    private static void validateFaq(TemplateInput input, String key) {
        if ((input.kind() != null && input.kind() != TemplateKind.FAQ) || !validFaqKey(key) || input.enabled() == null
                || input.aliases() == null || input.aliases().size() > MAX_ALIASES) {
            throw invalid("请检查 FAQ 模板键、启用状态和别名数量。");
        }
    }

    private static boolean validFaqKey(String key) {
        return key != null && KEY.matcher(key).matches() && !key.startsWith("system_");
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

    /** 幂等软删除 FAQ 及其别名。删除系统模板报 DATA_CONFLICT（409）。 */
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

    /**
     * 保存子串（1）或 ASCII 单词（2）黑名单。短语依次经 NFKC、转小写、去零宽字符、
     * 折叠空白、仅去首尾空格，剩余控制字符由 {@link AgentProtectionSnapshot#validPhrase(int, String)} 拒绝。
     * 字段非法报 422，目标规则缺失报 404，规则冲突或超出总容量报 409，
     * 数据访问失败或缺少系统模板报 503。
     */
    public BlockView saveBlock(Long id, BlockInput input) {
        // 先校验匹配模式、优先级范围及标准化短语，再在串行写锁事务内落库并刷新内存快照。
        String phrase = validatedBlockPhrase(input);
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

    private static String validatedBlockPhrase(BlockInput input) {
        if (input.mode() == null || (input.mode() != CONTAINS && input.mode() != WORD)
                || input.priority() == null || input.priority() < 0 || input.priority() > 999
                || input.enabled() == null) {
            throw invalid("请检查黑名单模式、优先级和启用状态。");
        }
        return requirePhrase(input.mode(), input.phrase());
    }

    /** 幂等软删除黑名单规则，指向 FAQ 别名的 ID 不执行写入。 */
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
        // 1. 读取全部未删除模板与规则，先核对 FAQ 与规则总容量上限防止配置膨胀。
        List<SiteStaticTemplate> templates = templateRows();
        List<AgentMatchRule> rules = rules();
        long faqCount = templates.stream()
                .filter(row -> row.getKind() == FAQ)
                .count();
        if (faqCount > MAX_FAQ || rules.size() > MAX_RULES) {
            throw new ApiException(ApiErrorCode.DATA_CONFLICT, "静态 FAQ 或匹配规则已达容量上限。");
        }
        // 2. 分流装配系统模板与各 FAQ 的启用别名映射。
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
        // 3. 强校验必需的系统拒答/离线模板存在且无孤立别名，通过后构造不可变只读快照。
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
        FAQ,
        SYSTEM_TEMPLATE
    }

    /** FAQ 的别名配置，也用于返回已保存的别名。 */
    public record AliasInput(
            // 写入时传原始短语，读取时返回归一化值。归一化后为 1 至 80 个码点且无剩余控制字符。
            String phrase,

            // 必填。别名及所属 FAQ 同时启用才参与匹配。
            Boolean enabled) {}

    /** 创建 FAQ 或更新模板的请求。 */
    public record TemplateInput(
            // FAQ 可省略或传 FAQ，更新系统模板时可省略或传 SYSTEM_TEMPLATE。
            TemplateKind kind,

            // FAQ 必填，匹配 [a-z][a-z0-9_-]{0,63}，且不能以 system_ 开头。系统模板可省略或传原键。
            String templateKey,

            // 须含非空白字符且不得含 NUL，FAQ 最多 2000 个 Unicode 码点，系统模板最多 400 个。
            String answer,

            // FAQ 必填，启用时至少需要一条启用别名。系统模板可省略或传 true。
            Boolean enabled,

            // FAQ 必填，最多 16 条，提交完整集合，停用时可传空列表。系统模板可省略或传空列表。
            List<AliasInput> aliases) {}

    /** 读取或保存模板后返回的配置。 */
    public record TemplateView(
            // 模板 ID。
            long id,

            // FAQ 或 SYSTEM_TEMPLATE。
            TemplateKind kind,

            // 模板键。
            String templateKey,

            // 保存的回复正文。
            String answer,

            // 是否启用，系统模板始终启用。
            boolean enabled,

            // 包含停用项的未软删除别名，系统模板返回空列表。
            List<AliasInput> aliases) {}

    /** 创建或更新黑名单规则的请求。 */
    public record BlockInput(
            // 必填。1 为 CONTAINS，2 为 WORD，3 专用于 FAQ 别名。
            Integer mode,

            // 归一化后最多 120 个码点，WORD 须匹配 [a-z0-9_]+，CONTAINS 至少 2 个码点且整体不得匹配该正则。
            String phrase,

            // 必填，范围 0 至 999，数值越小越优先。存储默认值为 100，接口仍要求显式传值。
            Integer priority,

            // 必填，仅启用的规则参与访客匹配。
            Boolean enabled) {}

    /** 读取或保存黑名单规则后返回的配置。 */
    public record BlockView(
            // 黑名单规则 ID。
            long id,

            // 数值型匹配模式，1 为 CONTAINS，2 为 WORD。
            int mode,

            // 保存的归一化短语。
            String phrase,

            // 保存的匹配优先级，数值越小越优先。
            int priority,

            // 是否参与访客匹配。
            boolean enabled) {}

    private record Change<T>(
            T result,

            AgentProtectionSnapshot snapshot) {}
}
