package dev.amai.portfolio.blog.controller;

import dev.amai.portfolio.web.cache.PublicJsonResponse;
import tools.jackson.databind.json.JsonMapper;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import dev.amai.portfolio.blog.entity.vo.BlogMetaVo;
import dev.amai.portfolio.blog.service.BlogService;
import dev.amai.portfolio.document.api.DocumentExportService;
import dev.amai.portfolio.document.api.DocumentImportTaskService;
import dev.amai.portfolio.web.advice.GlobalExceptionHandler;
import java.time.LocalDateTime;
import java.util.List;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

class BlogMetaContractTest {
    private final BlogService blogService = mock(BlogService.class);
    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(new BlogController(
                    blogService, mock(DocumentExportService.class), mock(DocumentImportTaskService.class), new PublicJsonResponse(JsonMapper.builder().build())))
            .setControllerAdvice(new GlobalExceptionHandler())
            .build();

    @Test
    void anonymousCatalogReturnsOnlyMetadataAndRevalidates() throws Exception {
        LocalDateTime publishedAt = LocalDateTime.of(2026, 1, 10, 12, 45);
        when(blogService.publicMeta(null)).thenReturn(List.of(new BlogMetaVo(7, "guide", "全文指南", publishedAt)));

        mvc.perform(get("/api/v1/blogs/meta"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "public, no-cache"))
                .andExpect(header().exists("ETag"))
                .andExpect(jsonPath("$.code").value("OK"))
                .andExpect(jsonPath("$.data[0].id").value(7))
                .andExpect(jsonPath("$.data[0].slug").value("guide"))
                .andExpect(jsonPath("$.data[0].title").value("全文指南"))
                .andExpect(jsonPath("$.data[0].publishedAt").exists())
                .andExpect(jsonPath("$.data[0].length()").value(4));
        verify(blogService).publicMeta(null);
    }

    @Test
    void trimsDeduplicatesAndRemovesBlankValuesInRepeatedOrCommaSeparatedInput() throws Exception {
        mvc.perform(get("/api/v1/blogs/meta").param("slugs", " guide ", "", "hidden", "guide"))
                .andExpect(status().isOk());
        mvc.perform(get("/api/v1/blogs/meta").param("slugs", " guide , , hidden , guide "))
                .andExpect(status().isOk());
        verify(blogService, times(2)).publicMeta(List.of("guide", "hidden"));
    }

    @Test
    void allBlankValuesDoNotRequestTheCatalog() throws Exception {
        mvc.perform(get("/api/v1/blogs/meta").param("slugs", " "))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data").isEmpty());
        verify(blogService).publicMeta(List.of());
    }

    @Test
    void countLimitAcceptsFiftyAndRejectsFiftyOneEvenWithDuplicates() throws Exception {
        String[] slugs = IntStream.range(0, 50).mapToObj(index -> "article-" + index).toArray(String[]::new);
        mvc.perform(get("/api/v1/blogs/meta").param("slugs", slugs)).andExpect(status().isOk());
        verify(blogService).publicMeta(List.of(slugs));

        mvc.perform(get("/api/v1/blogs/meta").param("slugs", "article,".repeat(50) + "article"))
                .andExpect(status().isUnprocessableEntity())
                .andExpect(jsonPath("$.code").value("VALIDATION_FAILED"));
        verifyNoMoreInteractions(blogService);
    }

    @ParameterizedTest
    @ValueSource(strings = {"post with spaces", "../private", "UPPERCASE"})
    void invalidSlugIsRejectedBeforeQuery(String slug) throws Exception {
        mvc.perform(get("/api/v1/blogs/meta").param("slugs", slug))
                .andExpect(status().isUnprocessableEntity())
                .andExpect(jsonPath("$.code").value("VALIDATION_FAILED"));
        verifyNoInteractions(blogService);
    }

    @Test
    void sparseIndexedInputIsRejectedBeforeQuery() throws Exception {
        mvc.perform(get("/api/v1/blogs/meta").param("slugs[2]", "guide"))
                .andExpect(status().isUnprocessableEntity())
                .andExpect(jsonPath("$.code").value("VALIDATION_FAILED"));
        verifyNoInteractions(blogService);
    }

    @Test
    void oversizedSlugIsRejectedBeforeQuery() throws Exception {
        mvc.perform(get("/api/v1/blogs/meta").param("slugs", "a".repeat(161)))
                .andExpect(status().isUnprocessableEntity());
        verifyNoInteractions(blogService);
    }
}
