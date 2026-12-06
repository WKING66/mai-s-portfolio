package dev.amai.portfolio.knowledge.component;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import dev.amai.portfolio.common.event.PublicSiteCatalogChanged;
import dev.amai.portfolio.knowledge.entity.model.KnowledgeCatalogRow;
import dev.amai.portfolio.knowledge.mapper.KnowledgeCatalogMapper;
import dev.amai.portfolio.portfolio.api.PublicPortfolioQuery;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

class PublicSiteCatalogSnapshotTest {
    private final KnowledgeCatalogMapper mapper = mock(KnowledgeCatalogMapper.class);

    private final PublicPortfolioQuery portfolio = mock(PublicPortfolioQuery.class);

    @Test
    void catalogAggregatesTagsPerDocumentAndKeepsStableOrder() {
        when(mapper.blogEntries(1)).thenReturn(List.of(
                new KnowledgeCatalogRow(2L, "Alpha", "postgres"),
                new KnowledgeCatalogRow(2L, "Alpha", "redis"),
                new KnowledgeCatalogRow(3L, "Beta", null)));
        when(portfolio.projects(null)).thenReturn(List.of(project("Portfolio", "站点本身")));
        when(portfolio.profile()).thenReturn(profile());
        PublicSiteCatalogSnapshot snapshot = new PublicSiteCatalogSnapshot(mapper, portfolio);

        PublicSiteCatalogSnapshot.Catalog catalog = snapshot.catalog();

        assertThat(catalog.blogs()).containsExactly(
                new PublicSiteCatalogSnapshot.BlogEntry("Alpha", List.of("postgres", "redis")),
                new PublicSiteCatalogSnapshot.BlogEntry("Beta", List.of()));
        assertThat(catalog.projects()).containsExactly(new PublicSiteCatalogSnapshot.ProjectEntry("Portfolio", "站点本身"));
        assertThat(catalog.profile().displayName()).isEqualTo("站长");
    }

    @Test
    void cacheServesTheSameSnapshotUntilItIsInvalidated() {
        when(mapper.blogEntries(1)).thenReturn(List.of());
        when(portfolio.projects(null)).thenReturn(List.of());
        when(portfolio.profile()).thenReturn(profile());
        PublicSiteCatalogSnapshot snapshot = new PublicSiteCatalogSnapshot(mapper, portfolio);

        PublicSiteCatalogSnapshot.Catalog first = snapshot.catalog();
        assertThat(snapshot.catalog()).isSameAs(first);
        verify(mapper, times(1)).blogEntries(1);

        // 公开内容提交后使快照失效，下一次读取重新查询当前公开视图。
        snapshot.invalidate(new PublicSiteCatalogChanged());
        assertThat(snapshot.catalog()).isNotSameAs(first);
        verify(mapper, times(2)).blogEntries(1);
    }

    @Test
    void blogEntriesStopAtTheEntryLimit() {
        List<KnowledgeCatalogRow> rows = new ArrayList<>();
        for (int index = 0; index < 70; index++) {
            rows.add(new KnowledgeCatalogRow(index + 1L, "文章 " + index, null));
        }
        when(mapper.blogEntries(1)).thenReturn(rows);
        when(portfolio.projects(null)).thenReturn(List.of());
        when(portfolio.profile()).thenReturn(profile());
        PublicSiteCatalogSnapshot snapshot = new PublicSiteCatalogSnapshot(mapper, portfolio);

        assertThat(snapshot.catalog().blogs()).hasSize(60);
    }

    @Test
    void profileBlogsAndProjectsShareOneTextBudget() {
        String blogTitle = "B".repeat(4000);
        String projectSummary = "P".repeat(3990);
        when(portfolio.profile()).thenReturn(profile());
        when(mapper.blogEntries(1)).thenReturn(List.of(new KnowledgeCatalogRow(1L, blogTitle, "x")));
        when(portfolio.projects(null)).thenReturn(List.of(project("P", projectSummary), project("Q", "")));
        PublicSiteCatalogSnapshot snapshot = new PublicSiteCatalogSnapshot(mapper, portfolio);

        // 资料 8 字符、博客 4001 字符和第一个项目 3991 字符正好用满共享预算。
        PublicSiteCatalogSnapshot.Catalog catalog = snapshot.catalog();
        assertThat(catalog.profile().techStack()).containsExactly("Java");
        assertThat(catalog.blogs()).containsExactly(new PublicSiteCatalogSnapshot.BlogEntry(blogTitle, List.of("x")));
        assertThat(catalog.projects()).containsExactly(new PublicSiteCatalogSnapshot.ProjectEntry("P", projectSummary));
    }

    @Test
    void missingTitlesUseEmptyTextWithoutInterruptingTheCatalog() {
        when(mapper.blogEntries(1)).thenReturn(List.of(new KnowledgeCatalogRow(1L, null, "Java")));
        when(portfolio.projects(null)).thenReturn(List.of(project(null, "摘要")));
        when(portfolio.profile()).thenReturn(profile());
        PublicSiteCatalogSnapshot snapshot = new PublicSiteCatalogSnapshot(mapper, portfolio);

        PublicSiteCatalogSnapshot.Catalog catalog = snapshot.catalog();
        assertThat(catalog.blogs()).containsExactly(new PublicSiteCatalogSnapshot.BlogEntry("", List.of("Java")));
        assertThat(catalog.projects()).containsExactly(new PublicSiteCatalogSnapshot.ProjectEntry("", "摘要"));
    }

    private static PublicPortfolioQuery.Project project(String title, String summary) {
        return new PublicPortfolioQuery.Project("slug", title, summary, null, null, null, List.of(), List.of());
    }

    private static PublicPortfolioQuery.Profile profile() {
        return new PublicPortfolioQuery.Profile("站长", "简介", "介绍", null, null, List.of("Java"));
    }
}
