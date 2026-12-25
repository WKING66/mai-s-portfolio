package dev.amai.portfolio.blog.service.impl;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

import dev.amai.portfolio.asset.api.AssetFileService;
import dev.amai.portfolio.blog.entity.domain.BlogPostDO;
import dev.amai.portfolio.blog.entity.request.BlogRequest;
import dev.amai.portfolio.blog.mapper.BlogPostMapper;
import dev.amai.portfolio.document.api.DocumentResourcePreparationService;
import dev.amai.portfolio.document.api.DocumentResourceViewService;
import dev.amai.portfolio.document.api.DocumentService;
import dev.amai.portfolio.document.entity.domain.Document;
import dev.amai.portfolio.document.enums.ContentStage;
import dev.amai.portfolio.security.context.AccountContext;
import jakarta.validation.Validator;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.springframework.transaction.PlatformTransactionManager;

class BlogWriteRetryTest {
    @Test
    void retryOfExistingCreationKeepsStoredFingerprintAndDoesNotPrepareFilesAgain() {
        var blogPostMapper = mock(BlogPostMapper.class);
        var documentService = mock(DocumentService.class);
        var resolver = mock(DocumentResourcePreparationService.class);
        var renderer = mock(DocumentResourceViewService.class);
        var files = mock(AssetFileService.class);
        var service = new BlogServiceImpl(blogPostMapper, documentService, null, resolver,
                null, renderer, files, null, null, null, mock(PlatformTransactionManager.class), mock(Validator.class), null, null);
        var request = new BlogRequest(null, "9872cfc3-65e1-4bfb-968d-09a3f0663900",
                "my-article", "中文标题", "摘要", "纯正文", List.of(1L, 2L), true, false, java.util.List.of());
        // 固定向量包含空绑定集合长度，重放时不能重复建稿。
        var creation = new DocumentService.Creation(9L,
                "eb39c45f3eda2d243b1393a219932da991eff1f66e3727580fc78d60573ed122");
        var blog = new BlogPostDO();
        blog.setId(11L);
        blog.setDocumentId(9L);
        blog.setPublishStatus(0);
        blog.setSlug("my-article");
        blog.setAllowVisitorDownload(1);
        var document = new Document(9L, 10L, 1L, ContentStage.DRAFT, true, false,
                "中文标题", "摘要", "纯正文", List.of(), List.of());
        when(documentService.findCreation(7L, request.requestId())).thenReturn(creation);
        when(blogPostMapper.selectOne(any())).thenReturn(blog);
        when(blogPostMapper.selectWithPublication(11L)).thenReturn(blog);
        when(documentService.read(9L, true)).thenReturn(document);
        when(renderer.resources(document, true)).thenReturn(List.of());

        try (var context = mockStatic(AccountContext.class)) {
            context.when(AccountContext::currentAccount)
                    .thenReturn(new AccountContext.Account(7L, "owner", List.of("OWNER")));
            assertThat(service.create(request).id()).isEqualTo(11);
        }

        verifyNoInteractions(resolver, files);
        verify(documentService, never()).create(anyLong(), anyInt(), any());
    }
}
