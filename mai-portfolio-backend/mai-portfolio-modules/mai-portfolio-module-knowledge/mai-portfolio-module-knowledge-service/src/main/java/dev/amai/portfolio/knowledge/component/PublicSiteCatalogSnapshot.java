package dev.amai.portfolio.knowledge.component;

import dev.amai.portfolio.common.event.PublicSiteCatalogChanged;
import dev.amai.portfolio.document.enums.ContentStage;
import dev.amai.portfolio.knowledge.entity.model.KnowledgeCatalogRow;
import dev.amai.portfolio.knowledge.mapper.KnowledgeCatalogMapper;
import dev.amai.portfolio.portfolio.api.PublicPortfolioQuery;
import io.swagger.v3.oas.annotations.media.Schema;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import org.springframework.transaction.event.TransactionPhase;
import org.springframework.transaction.event.TransactionalEventListener;

/**
 * 公开站点内容目录快照：汇总公开内容的标题、标签与摘要，博客限定为公开且允许索引的正式内容。
 * 公开内容写入提交后立即使进程内快照失效，直接改库的数据变更由 TTL 刷新。
 */
@Service
public class PublicSiteCatalogSnapshot {
    private static final int BLOG_LIMIT = 60;

    private static final int BLOG_TAG_LIMIT = 8;

    private static final int TEXT_BUDGET = 8000;

    @Schema(description = "公开博客目录条目，不含正文")
    public record BlogEntry(
            @Schema(description = "文章正式标题")
            String title,

            @Schema(description = "正式正文标签名称，按名称排序")
            List<String> tags,

            @Schema(description = "文章路由标识，供 AI 服务内部使用")
            String slug,

            @Schema(description = "正式正文摘要，无有效摘要或预算不足时为空字符串")
            String summary) {}

    @Schema(description = "公开项目目录条目，只含标题与摘要")
    public record ProjectEntry(
            @Schema(description = "项目标题")
            String title,

            @Schema(description = "项目摘要")
            String summary) {}

    @Schema(description = "站长公开资料摘要")
    public record Profile(
            @Schema(description = "公开展示名")
            String displayName,

            @Schema(description = "一句话简介")
            String headline,

            @Schema(description = "公开技术栈")
            List<String> techStack) {}

    @Schema(description = "站点公开内容目录快照")
    public record Catalog(
            @Schema(description = "公开且允许索引的博客条目")
            List<BlogEntry> blogs,

            @Schema(description = "已发布项目的目录条目")
            List<ProjectEntry> projects,

            @Schema(description = "站长公开资料摘要")
            Profile profile) {}

    /** 缓存只保存公开目录信息，不含正文、草稿、私有文章或后台字段。 */
    private record CachedCatalog(
            Catalog catalog,

            Instant expiresAt) {}

    private final KnowledgeCatalogMapper knowledgeCatalogMapper;

    private final PublicPortfolioQuery publicPortfolioQuery;

    @Value("${knowledge.site-catalog.cache-ttl:PT5M}")
    private Duration catalogCacheTtl = Duration.ofMinutes(5);

    private CachedCatalog cachedCatalog;

    public PublicSiteCatalogSnapshot(KnowledgeCatalogMapper knowledgeCatalogMapper,
            PublicPortfolioQuery publicPortfolioQuery) {
        this.knowledgeCatalogMapper = knowledgeCatalogMapper;
        this.publicPortfolioQuery = publicPortfolioQuery;
    }

    /**
     * 读取当前公开内容目录，命中未过期快照时直接返回同一份不可变结构。
     *
     * @return 顺序稳定的公开目录，例如带标题、标签和摘要的博客条目
     */
    public synchronized Catalog catalog() {
        Instant now = Instant.now();
        if (cachedCatalog != null && now.isBefore(cachedCatalog.expiresAt())) {
            return cachedCatalog.catalog();
        }
        TextBudget budget = new TextBudget();
        Profile profile = profile(budget);
        Catalog catalog = new Catalog(blogs(budget), projects(budget), profile);
        cachedCatalog = new CachedCatalog(catalog, now.plus(catalogCacheTtl));
        return catalog;
    }

    /** 按文档聚合标签，先为所有入选博客分配标题和标签预算，再用剩余预算纳入完整摘要。 */
    private List<BlogEntry> blogs(TextBudget budget) {
        Map<Long, BlogEntry> entries = new LinkedHashMap<>();
        // 1. 优先分配标题和标签预算，路由标识只用于内部定位。
        for (KnowledgeCatalogRow row : knowledgeCatalogMapper.blogEntries(ContentStage.PUBLISHED.code())) {
            BlogEntry existing = entries.get(row.documentId());
            if (existing == null) {
                String title = row.title() == null ? "" : row.title();
                if (entries.size() == BLOG_LIMIT || !budget.include(title)) {
                    break;
                }
                existing = new BlogEntry(title, new ArrayList<>(), row.slug(), row.summary());
                entries.put(row.documentId(), existing);
            }
            if (row.tag() != null && existing.tags().size() < BLOG_TAG_LIMIT && budget.include(row.tag())) {
                existing.tags().add(row.tag());
            }
        }
        // 2. 依次尝试纳入完整摘要。跳过装不下的摘要后，后续条目仍可使用剩余预算。
        List<BlogEntry> blogs = new ArrayList<>(entries.size());
        for (BlogEntry entry : entries.values()) {
            String summary = entry.summary();
            if (summary == null || summary.trim().isEmpty() || !budget.include(summary)) {
                summary = "";
            }
            blogs.add(new BlogEntry(entry.title(), List.copyOf(entry.tags()), entry.slug(), summary));
        }
        return List.copyOf(blogs);
    }

    /** 项目摘要复用公开列表投影，并使用资料和博客用剩的预算。 */
    private List<ProjectEntry> projects(TextBudget budget) {
        List<ProjectEntry> entries = new ArrayList<>();
        for (PublicPortfolioQuery.Project project : publicPortfolioQuery.projects(null)) {
            String title = project.title() == null ? "" : project.title();
            String summary = project.summary() == null ? "" : project.summary();
            if (!budget.include(title, summary)) {
                break;
            }
            entries.add(new ProjectEntry(title, summary));
        }
        return List.copyOf(entries);
    }

    private Profile profile(TextBudget budget) {
        PublicPortfolioQuery.Profile profile = publicPortfolioQuery.profile();
        String displayName = budget.include(profile.displayName()) ? profile.displayName() : "";
        String headline = budget.include(profile.headline()) ? profile.headline() : "";
        List<String> techStack = new ArrayList<>();
        for (String tag : profile.techStack()) {
            if (!budget.include(tag)) {
                break;
            }
            techStack.add(tag);
        }
        return new Profile(displayName, headline, List.copyOf(techStack));
    }

    /** 单次目录加载的文本预算。每次只扣除完整纳入的字段。 */
    private static final class TextBudget {
        private int remaining = TEXT_BUDGET;

        private boolean include(String... parts) {
            int cost = 0;
            for (String part : parts) {
                cost += part.length();
            }
            if (cost > remaining) {
                return false;
            }
            remaining -= cost;
            return true;
        }
    }

    /**
     * 文档、项目、站长资料或精选标签提交后使快照失效。
     *
     * @param event 公开内容变更事件
     */
    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    public synchronized void invalidate(PublicSiteCatalogChanged event) {
        cachedCatalog = null;
    }
}
