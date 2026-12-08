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
                new KnowledgeCatalogRow(2L, "Alpha", "postgres", "alpha", "数据库说明"),
                new KnowledgeCatalogRow(2L, "Alpha", "redis", "alpha", "数据库说明"),
                new KnowledgeCatalogRow(3L, "Beta", null, "beta", "   ")));
        when(portfolio.projects(null)).thenReturn(List.of(project("Portfolio", "站点本身")));
        when(portfolio.profile()).thenReturn(profile());
        PublicSiteCatalogSnapshot snapshot = new PublicSiteCatalogSnapshot(mapper, portfolio);

        PublicSiteCatalogSnapshot.Catalog catalog = snapshot.catalog();

        assertThat(catalog.blogs()).containsExactly(
                new PublicSiteCatalogSnapshot.BlogEntry("Alpha", List.of("postgres", "redis"), "alpha", "数据库说明"),
                new PublicSiteCatalogSnapshot.BlogEntry("Beta", List.of(), "beta", ""));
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
            rows.add(new KnowledgeCatalogRow(index + 1L, "文章 " + index, null, "article-" + index, null));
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
        when(mapper.blogEntries(1)).thenReturn(List.of(new KnowledgeCatalogRow(1L, blogTitle, "x", "budget", "摘要".repeat(1000))));
        when(portfolio.projects(null)).thenReturn(List.of(project("P", projectSummary), project("Q", "")));
        PublicSiteCatalogSnapshot snapshot = new PublicSiteCatalogSnapshot(mapper, portfolio);

        // 资料 8 字符、博客 4001 字符和第一个项目 3991 字符正好用满共享预算。
        PublicSiteCatalogSnapshot.Catalog catalog = snapshot.catalog();
        assertThat(catalog.profile().techStack()).containsExactly("Java");
        assertThat(catalog.blogs()).containsExactly(
                new PublicSiteCatalogSnapshot.BlogEntry(blogTitle, List.of("x"), "budget", ""));
        assertThat(catalog.projects()).containsExactly(new PublicSiteCatalogSnapshot.ProjectEntry("P", projectSummary));
    }

    @Test
    void reservesTitlesTagsAndProjectsBeforeIncludingWholeSummariesInOrder() {
        String tooLongForRemainingBudget = "甲".repeat(97);
        String fittingLegacySummary = " " + "乙".repeat(94) + " ";
        List<KnowledgeCatalogRow> rows = new ArrayList<>();
        rows.add(new KnowledgeCatalogRow(1L, "Alpha", "redis", "alpha", tooLongForRemainingBudget));
        for (int index = 10; index < 49; index++) {
            rows.add(new KnowledgeCatalogRow(index, "B".repeat(192) + index, "postgres",
                    "article-" + index, index == 48 ? fittingLegacySummary : null));
        }
        when(mapper.blogEntries(1)).thenReturn(rows);
        when(portfolio.projects(null)).thenReturn(List.of(project("Portal", "项目")));
        when(portfolio.profile()).thenReturn(profile());
        PublicSiteCatalogSnapshot snapshot = new PublicSiteCatalogSnapshot(mapper, portfolio);

        // 资料 8 字、首篇标题和标签 10 字、其余 39 篇各 202 字、项目 8 字，剩余 96 字。
        PublicSiteCatalogSnapshot.Catalog catalog = snapshot.catalog();
        assertThat(catalog.blogs()).extracting(PublicSiteCatalogSnapshot.BlogEntry::title)
                .containsExactlyElementsOf(rows.stream()
                        .map(KnowledgeCatalogRow::title)
                        .toList());
        assertThat(catalog.blogs()).extracting(PublicSiteCatalogSnapshot.BlogEntry::tags)
                .containsExactlyElementsOf(rows.stream()
                        .map(row -> List.of(row.tag()))
                        .toList());
        assertThat(catalog.blogs().getFirst()).isEqualTo(
                new PublicSiteCatalogSnapshot.BlogEntry("Alpha", List.of("redis"), "alpha", ""));
        assertThat(catalog.blogs().getLast().slug()).isEqualTo("article-48");
        assertThat(catalog.blogs().getLast().summary()).isEqualTo(fittingLegacySummary);
        assertThat(catalog.projects()).containsExactly(new PublicSiteCatalogSnapshot.ProjectEntry("Portal", "项目"));
    }

    @Test
    void missingTitlesAndSlugsUseEmptyTextWithoutInterruptingTheCatalog() {
        when(mapper.blogEntries(1)).thenReturn(List.of(new KnowledgeCatalogRow(1L, null, "Java", null, null)));
        when(portfolio.projects(null)).thenReturn(List.of(project(null, "摘要")));
        when(portfolio.profile()).thenReturn(profile());
        PublicSiteCatalogSnapshot snapshot = new PublicSiteCatalogSnapshot(mapper, portfolio);

        PublicSiteCatalogSnapshot.Catalog catalog = snapshot.catalog();
        assertThat(catalog.blogs()).containsExactly(
                new PublicSiteCatalogSnapshot.BlogEntry("", List.of("Java"), "", ""));
        assertThat(catalog.projects()).containsExactly(new PublicSiteCatalogSnapshot.ProjectEntry("", "摘要"));
    }

    private static PublicPortfolioQuery.Project project(String title, String summary) {
        return new PublicPortfolioQuery.Project("slug", title, summary, null, null, null, List.of(), List.of());
    }

    private static PublicPortfolioQuery.Profile profile() {
        return new PublicPortfolioQuery.Profile("站长", "简介", "介绍", null, null, List.of("Java"));
    }
}
