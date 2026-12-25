package dev.amai.portfolio.blog.service.impl;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

import dev.amai.portfolio.blog.entity.domain.BlogPostDO;
import dev.amai.portfolio.blog.entity.dto.PublishedBlogData;
import dev.amai.portfolio.blog.entity.vo.BlogMetaVo;
import dev.amai.portfolio.blog.mapper.BlogPostMapper;
import dev.amai.portfolio.document.api.DocumentResourceViewService;
import dev.amai.portfolio.document.api.DocumentService;
import dev.amai.portfolio.document.entity.domain.*;
import dev.amai.portfolio.document.enums.ContentStage;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import jakarta.validation.Validator;
import java.time.LocalDateTime;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.springframework.transaction.PlatformTransactionManager;

class BlogPublicReadTest {
    @Test
    void metadataUsesOnlyTheFormalProjectionAndDoesNotFallbackForAnEmptyFilter() {
        BlogPostMapper blogPostMapper = mock(BlogPostMapper.class);
        DocumentService documentService = mock(DocumentService.class);
        var renderer = mock(DocumentResourceViewService.class);
        var row = new BlogPostDO();
        row.setId(1L);
        row.setDocumentId(9L);
        when(blogPostMapper.selectByIds(List.of(1L))).thenReturn(List.of(row));
        when(renderer.publicIds(anyList())).thenReturn(java.util.Set.of(9L));
        BlogServiceImpl blogService = new BlogServiceImpl(blogPostMapper, documentService, null, null, null,
                renderer, null, null, null, null, mock(PlatformTransactionManager.class), mock(Validator.class), null, null);
        List<String> slugs = List.of("public-post", "unavailable");
        BlogMetaVo published = new BlogMetaVo(1, "public-post", "正式标题", LocalDateTime.now());
        when(blogPostMapper.selectPublicMeta(null, ContentStage.PUBLISHED.code())).thenReturn(List.of(published));
        when(blogPostMapper.selectPublicMeta(slugs, ContentStage.PUBLISHED.code())).thenReturn(List.of(published));

        assertThat(blogService.publicMeta(null)).containsExactly(published);
        assertThat(blogService.publicMeta(slugs)).containsExactly(published);
        assertThat(blogService.publicMeta(List.of())).isEmpty();
        verify(blogPostMapper).selectPublicMeta(null, ContentStage.PUBLISHED.code());
        verify(blogPostMapper).selectPublicMeta(slugs, ContentStage.PUBLISHED.code());
        verify(blogPostMapper, times(2)).selectByIds(List.of(1L));
        verifyNoMoreInteractions(blogPostMapper);
        verify(documentService, times(2)).publishedCandidates(java.util.Set.of(9L));
    }

    @Test
    void publishedSubjectIsReusedWithoutReadingIdentityOrDraftAgain() {
        var blogPostMapper = mock(BlogPostMapper.class);
        var documentService = mock(DocumentService.class);
        var renderer = mock(DocumentResourceViewService.class);
        var service = new BlogServiceImpl(blogPostMapper, documentService, null, null, null,
                renderer, null, null, null, null, mock(PlatformTransactionManager.class), mock(Validator.class), null, null);
        var article = new PublishedBlogData();
        var blog = new BlogPostDO();
        blog.setId(1L);
        blog.setDocumentId(2L);
        blog.setPublishStatus(1);
        blog.setSlug("article");
        blog.setAllowVisitorDownload(1);
        article.setBlog(blog);
        article.setDocument(new PublishedDocumentData());
        var document = new Document(2, 3, 4, ContentStage.PUBLISHED, false, true,
                "正式标题", "", "正式正文", List.of(), List.of());
        when(blogPostMapper.selectPublishedArticle("article", 1, 1)).thenReturn(article);
        when(documentService.readPublished(article.getDocument())).thenReturn(document);
        when(renderer.publicMarkdown(document)).thenReturn("正式正文");

        var result = service.publicArticle("article");

        assertThat(result.content()).isEqualTo("正式正文");
        assertThat(result.getClass().getRecordComponents()).extracting(java.lang.reflect.RecordComponent::getName)
                .doesNotContain("hasDraft", "revision", "resources", "previewIssue");
        verify(documentService).readPublished(article.getDocument());
        verifyNoMoreInteractions(documentService);
        verify(blogPostMapper).selectPublishedArticle("article", 1, 1);
        verifyNoMoreInteractions(blogPostMapper);
    }

    @Test
    void missingOrUnpublishedArticleDoesNotLoadOrSignResources() {
        var blogPostMapper = mock(BlogPostMapper.class);
        var documentService = mock(DocumentService.class);
        var renderer = mock(DocumentResourceViewService.class);
        var service = new BlogServiceImpl(blogPostMapper, documentService, null, null, null,
                renderer, null, null, null, null, mock(PlatformTransactionManager.class), mock(Validator.class), null, null);

        assertThatThrownBy(() -> service.publicArticle("hidden"))
                .isInstanceOfSatisfying(ApiException.class,
                        failure -> assertThat(failure.code()).isEqualTo(ApiErrorCode.NOT_FOUND));
        verifyNoInteractions(documentService, renderer);
    }
}
