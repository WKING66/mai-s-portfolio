package dev.amai.portfolio;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import dev.amai.portfolio.datasource.DataAccessExceptionHandler;
import dev.amai.portfolio.knowledge.advice.KnowledgeExceptionHandler;
import dev.amai.portfolio.knowledge.component.DocumentAuthSnapshot;
import dev.amai.portfolio.knowledge.component.PublicSiteCatalogSnapshot;
import dev.amai.portfolio.knowledge.controller.KnowledgeController;
import dev.amai.portfolio.knowledge.service.KnowledgeSyncService;
import dev.amai.portfolio.web.advice.GlobalExceptionHandler;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.method.annotation.HandlerMethodValidationException;

class KnowledgeExceptionHandlerTest {
    private final KnowledgeSyncService knowledgeSyncService = mock(KnowledgeSyncService.class);

    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(
                    new KnowledgeProbe(knowledgeSyncService), new PublicProbe())
            .setControllerAdvice(
                    new GlobalExceptionHandler(), new DataAccessExceptionHandler(), new KnowledgeExceptionHandler())
            .build();

    @Test
    void publicDtoValidationUsesGlobalHandler() throws Exception {
        mvc.perform(post("/public-probe/input").contentType(MediaType.APPLICATION_JSON).content("{}"))
                .andExpect(status().isUnprocessableEntity())
                .andExpect(jsonPath("$.code").value("VALIDATION_FAILED"));
    }

    @Test
    void publicDatabaseConstraintUsesDatasourceHandler() throws Exception {
        mvc.perform(get("/public-probe/conflict"))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("DATA_CONFLICT"));
    }

    @Test
    void knowledgeDatabaseConstraintUsesHigherPriorityKnowledgeHandler() throws Exception {
        when(knowledgeSyncService.claim(1)).thenThrow(new DataIntegrityViolationException("test constraint"));

        mvc.perform(post(KnowledgeController.PREFIX + "/sync/claims")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"workerId\":\"test-worker\"}"))
                .andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.code").value("KNOWLEDGE_UNAVAILABLE"));
    }

    @Test
    void publicReturnValueValidationUsesInternalErrorEnvelope() throws Exception {
        assertInvalidReturn("/public-probe/return-value");
    }

    @Test
    void knowledgeReturnValueValidationUsesInternalErrorEnvelope() throws Exception {
        assertInvalidReturn(KnowledgeController.PREFIX + "/test-return-value");
    }

    private void assertInvalidReturn(String path) throws Exception {
        mvc.perform(get(path))
                .andExpect(status().isInternalServerError())
                .andExpect(jsonPath("$.code").value("INTERNAL_ERROR"))
                .andExpect(result -> assertThat(result.getResolvedException())
                        .isInstanceOfSatisfying(HandlerMethodValidationException.class,
                                exception -> assertThat(exception.isForReturnValue()).isTrue()));
    }

    @RestController
    static class PublicProbe {
        @PostMapping("/public-probe/input")
        void input(@Valid @RequestBody ProbeInput input) {}

        @GetMapping("/public-probe/conflict")
        String conflict() {
            throw new DataIntegrityViolationException("test constraint");
        }

        @NotNull
        @GetMapping("/public-probe/return-value")
        String invalidReturn() {
            return null;
        }
    }

    record ProbeInput(
            @NotBlank
            String name) {}

    static class KnowledgeProbe extends KnowledgeController {
        KnowledgeProbe(KnowledgeSyncService knowledgeSyncService) {
            super(knowledgeSyncService, mock(DocumentAuthSnapshot.class),
                    mock(PublicSiteCatalogSnapshot.class));
        }

        @NotNull
        @GetMapping("/test-return-value")
        String invalidReturn() {
            return null;
        }
    }
}
