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
 * <p>初始化依赖数据库中预置的系统模板。管理写入在单实例内串行执行，在独立事务中
 * 校验候选配置，提交成功后才发布不可变的内存快照。访客匹配只读取已发布的快照。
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

    /**
     * 装配保护配置的持久层和独立写事务。
     *
     * @param siteStaticTemplateMapper 系统模板与 FAQ 的持久层
     * @param agentMatchRuleMapper 黑名单与 FAQ 别名的持久层
     * @param transactionTemplate 提供事务管理器的事务模板
     */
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
     * 匹配访客提问，先检查黑名单，再检查无摘录的 FAQ。
     *
     * @param question 非空引用的访客提问，由快照归一化
     * @param quote 引用摘录，为 {@code null} 时允许匹配 FAQ
     * @return 命中的回复类型及正文，未命中时返回 {@code null}
     * @throws ApiException 快照尚未就绪时返回 {@code AGENT_UNAVAILABLE}（503）
     */
    public AgentProtectionSnapshot.Match match(String question, String quote) {
        AgentProtectionSnapshot current = snapshot.get();
        if (current == null) {
            throw missingTemplates();
        }
        return current.match(question, quote);
    }

    /**
     * 读取访客离线导览文案。
     *
     * @return 已发布的 {@code system_offline} 正文，快照尚未就绪时使用内置文案
     */
    public String offlineText() {
        AgentProtectionSnapshot current = snapshot.get();
        return current == null ? DEFAULT_OFFLINE_TEXT : current.offlineText();
    }

    /**
     * 查询可供站长编辑的系统模板与 FAQ。
     *
     * @return 未软删除的模板及其别名，包含停用的 FAQ 和别名
     */
    public List<TemplateView> templates() {
        Map<Long, List<AgentMatchRule>> aliases = aliasesByTemplate(rules());
        return templateRows().stream()
                .map(row -> templateView(row, aliases.getOrDefault(row.getId(), List.of())))
                .toList();
    }

    /**
     * 查询单个系统模板或 FAQ 的配置。
     *
     * @param id 模板 ID
     * @return 模板及其未软删除的别名，包含停用项
     * @throws ApiException 模板不存在或已软删除时返回 {@code NOT_FOUND}（404）
     */
    public TemplateView template(long id) {
        return templateView(requireTemplate(id), rulesFor(id));
    }

    /**
     * 保存 FAQ，或更新内置系统模板的正文。
     *
     * <p>{@code id} 为 {@code null} 时仅可创建 FAQ。FAQ 更新会全量替换别名集合，
     * 请求中省略的已有别名会被软删除，归一化后重复的别名会被拒绝。启用的 FAQ 至少
     * 需要一条启用别名。容量包括停用项，未软删除的 FAQ 最多 {@value #MAX_FAQ} 条，
     * 匹配规则（黑名单和 FAQ 别名合计）最多 {@value #MAX_RULES} 条，
     * 每个 FAQ 最多 {@value #MAX_ALIASES} 条别名。
     *
     * <p>{@code system_refusal} 和 {@code system_offline} 只允许修改 {@code answer}。
     * 类型和模板键若提供须与原值相同，不能停用，也不能附加别名。
     *
     * @param id 待更新的模板 ID，传 {@code null} 创建 FAQ
     * @param input 模板字段与完整别名集合，详见 {@link TemplateInput}
     * @return 保存后的模板配置及归一化后的别名
     * @throws ApiException 字段或别名校验失败时返回 {@code VALIDATION_FAILED}（422），
     *         目标不存在或已删除时返回 {@code NOT_FOUND}（404），模板键或别名重复、超出
     *         总容量时返回 {@code DATA_CONFLICT}（409），存储不可用或系统模板缺失时返回
     *         {@code AGENT_UNAVAILABLE}（503）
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

    /**
     * 在同一事务中软删除 FAQ 及其关联别名，目标不存在或已软删除时幂等返回。
     *
     * @param id 待删除的模板 ID
     * @throws ApiException 删除系统模板时返回 {@code DATA_CONFLICT}（409），
     *         存储不可用或系统模板缺失时返回 {@code AGENT_UNAVAILABLE}（503）
     */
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

    /**
     * 查询可供站长编辑的黑名单。
     *
     * @return 未软删除的黑名单规则，包含停用项
     */
    public List<BlockView> blocks() {
        return rules().stream()
                .filter(rule -> rule.getMode() != FAQ_ALIAS)
                .map(AgentProtectionService::blockView)
                .toList();
    }

    /**
     * 查询单条黑名单规则。
     *
     * @param id 黑名单规则 ID
     * @return 规则的匹配方式、归一化短语、优先级和启用状态
     * @throws ApiException ID 不对应未软删除的黑名单规则时返回 {@code NOT_FOUND}（404）
     */
    public BlockView block(long id) {
        return blockView(requireBlock(id));
    }

    /**
     * 创建或更新黑名单规则，校验失败时不回显原始短语。
     *
     * <p>短语依次经过 NFKC、按 {@code Locale.ROOT} 转小写、移除零宽字符、
     * 折叠 Unicode 空白为单个空格、仅移除首尾空格。归一化后剩余的控制字符
     * 由 {@link AgentProtectionSnapshot#validPhrase(int, String)} 拒绝。
     *
     * @param id 待更新的黑名单规则 ID，传 {@code null} 创建规则
     * @param input 匹配模式、原始短语、优先级和启用状态，详见 {@link BlockInput}
     * @return 保存后的黑名单规则及归一化短语
     * @throws ApiException 字段非法时返回 {@code VALIDATION_FAILED}（422），
     *         待更新的黑名单不存在时返回 {@code NOT_FOUND}（404），重复或规则总数超限时
     *         返回 {@code DATA_CONFLICT}（409），存储不可用或系统模板缺失时返回
     *         {@code AGENT_UNAVAILABLE}（503）
     */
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

    /**
     * 仅软删除黑名单规则。ID 不存在、已软删除或属于 FAQ 别名时幂等返回。
     *
     * @param id 待删除的黑名单规则 ID
     * @throws ApiException 存储不可用或系统模板缺失时返回 {@code AGENT_UNAVAILABLE}（503）
     */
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

    /** 管理端 JSON 使用的模板类型。 */
    public enum TemplateKind {
        /** 依靠启用别名匹配访客提问的静态问答。 */
        FAQ,

        /** 数据库预置的拒绝或离线文案，仅允许编辑正文。 */
        SYSTEM_TEMPLATE
    }

    /**
     * FAQ 的匹配别名，也用于返回已保存的别名。
     *
     * @param phrase 写入时提交原始短语，读取时返回归一化短语。归一化后须有 1 至 80 个
     *         Unicode 码点，且无剩余控制字符
     * @param enabled 必填，启用后仍须所属 FAQ 已启用才参与匹配
     */
    public record AliasInput(
            String phrase,

            Boolean enabled) {}

    /**
     * 创建 FAQ 或编辑模板的请求。
     *
     * <p>创建启用的 FAQ 示例：
     * <pre>{@code
     * {"kind":"FAQ","templateKey":"about","answer":"请查看关于页。",
     *  "enabled":true,"aliases":[{"phrase":"关于本站","enabled":true}]}
     * }</pre>
     * <p>更新系统模板可只提交 {@code {"answer":"向导暂时离线。"}}。
     *
     * @param kind FAQ 可省略或传 {@code FAQ}，更新系统模板时可省略或传 {@code SYSTEM_TEMPLATE}
     * @param templateKey FAQ 必填，匹配 {@code [a-z][a-z0-9_-]{0,63}}，禁止使用 {@code system_} 前缀。
     *         更新系统模板时可省略或原样传入
     * @param answer 必须含非空白字符且不含 NUL。FAQ 最多 2000 个 Unicode 码点，
     *         系统模板最多 400 个
     * @param enabled FAQ 必填，启用后可参与匹配。更新系统模板时可省略或传 {@code true}
     * @param aliases FAQ 必填，提交保存后的完整别名集合，可在停用时传空列表。
     *         更新系统模板时可省略或传空列表
     */
    public record TemplateInput(
            TemplateKind kind,

            String templateKey,

            String answer,

            Boolean enabled,

            List<AliasInput> aliases) {}

    /**
     * 站长读取或保存模板后取得的配置。
     *
     * @param id 模板 ID
     * @param kind 模板类型
     * @param templateKey 模板键
     * @param answer 保存的回复正文
     * @param enabled 模板是否启用，系统模板始终启用
     * @param aliases 未软删除的归一化别名，包含停用项，系统模板返回空列表
     */
    public record TemplateView(
            long id,

            TemplateKind kind,

            String templateKey,

            String answer,

            boolean enabled,

            List<AliasInput> aliases) {}

    /**
     * 创建或更新黑名单的请求。
     *
     * <pre>{@code
     * {"mode":2,"phrase":"example","priority":100,"enabled":true}
     * }</pre>
     *
     * @param mode 必填，{@code 1} 为子串匹配（CONTAINS），{@code 2} 为 ASCII 单词匹配（WORD）。
     *         {@code 3}（FAQ_ALIAS）仅用于 FAQ 别名，不能在此提交
     * @param phrase 原始短语。归一化后最多 120 个 Unicode 码点且不得含剩余控制字符。
     *         WORD 必须匹配 {@code [a-z0-9_]+}，命中时两端须为字符串边缘或非 ASCII 词字符。
     *         CONTAINS 至少 2 个码点，且短语整体不得匹配 {@code [a-z0-9_]+}
     * @param priority 必填，范围 0 至 999，数值越小越先匹配。存储默认值为 100，
     *         管理接口仍要求显式传值
     * @param enabled 必填，只有启用的黑名单规则参与访客匹配
     */
    public record BlockInput(
            Integer mode,

            String phrase,

            Integer priority,

            Boolean enabled) {}

    /**
     * 站长读取或保存黑名单规则后取得的配置。
     *
     * @param id 黑名单规则 ID
     * @param mode 数值型匹配模式，取值同 {@link BlockInput}
     * @param phrase 已保存的归一化短语
     * @param priority 保存的匹配优先级，较小值优先
     * @param enabled 是否参与访客匹配
     */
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
