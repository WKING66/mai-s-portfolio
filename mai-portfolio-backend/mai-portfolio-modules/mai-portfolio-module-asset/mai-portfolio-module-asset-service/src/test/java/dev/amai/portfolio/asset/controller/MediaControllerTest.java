package dev.amai.portfolio.asset.controller;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import dev.amai.portfolio.asset.api.AssetFileContent;
import dev.amai.portfolio.asset.api.AssetFileService;
import dev.amai.portfolio.asset.api.AssetType;
import dev.amai.portfolio.asset.api.AssetView;
import dev.amai.portfolio.asset.component.MediaPathFactory;
import dev.amai.portfolio.asset.component.MediaResponseWriter;
import dev.amai.portfolio.asset.mapper.MediaAssetMapper;
import dev.amai.portfolio.asset.service.AssetService;
import jakarta.servlet.Filter;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.servlet.http.HttpServletResponseWrapper;
import dev.amai.portfolio.web.exception.ApiErrorCode;
import dev.amai.portfolio.web.exception.ApiException;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.URI;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.EnumSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.http.ContentDisposition;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

class MediaControllerTest {
    private static final String PUBLIC_PATH = "/api/v1/media/public/19/ee5011689da6b29def2ed3aed989f3fa";
    private final MediaPathFactory paths = new MediaPathFactory("00".repeat(32));
    private final MediaAssetMapper assets = mock(MediaAssetMapper.class);
    private final AssetFileService files = mock(AssetFileService.class);
    private final MediaResponseWriter writer = new MediaResponseWriter(files, "proxy");

    @Test
    void canonicalPathMatchesKnownHmacAndEncodedAliasesDoNotReachDatabase() throws Exception {
        assertThat(paths.path(19L, AssetView.PUBLIC)).isEqualTo(PUBLIC_PATH);
        var mvc = MockMvcBuilders.standaloneSetup(new PublicMediaController(paths, assets, writer)).build();
        for (String alias : new String[] {
                PUBLIC_PATH.replace("/19/", "/%319/"),
                PUBLIC_PATH.replace("/19/", "/19;extra=1/"),
                PUBLIC_PATH + "/",
                PUBLIC_PATH.replace("/19/", "/9223372036854775808/")}) {
            mvc.perform(get(URI.create(alias))).andExpect(status().isNotFound())
                    .andExpect(content().string("")).andExpect(header().string("Cache-Control", "no-store"));
        }
        verifyNoInteractions(assets, files);
    }

    @ParameterizedTest
    @ValueSource(strings = {
        "report.pdf", "archive.tar.gz", "document.docx", "table.xlsx", "README",
        "说明 文档+v2.pdf", "report \"final\"; 100% *'.zip"
    })
    void attachmentUsesTrustedOriginalFilenameAndClosesStream(String name) throws Exception {
        var input = spy(new ByteArrayInputStream(new byte[] {8, 9}));
        when(files.openReady(19L)).thenReturn(new AssetFileContent(input, 2, name, "text/html", AssetType.FILE));
        when(assets.isPublic(19L)).thenReturn(true);
        var mvc = MockMvcBuilders.standaloneSetup(new PublicMediaController(paths, assets, writer)).build();
        var response = mvc.perform(get(PUBLIC_PATH)).andExpect(status().isOk())
                .andExpect(content().bytes(new byte[] {8, 9}))
                .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                .andReturn().getResponse();
        String header = response.getHeader("Content-Disposition");
        assertThat(header).contains("filename*=UTF-8''");
        assertThat(header.chars().allMatch(value -> value >= 32 && value < 127)).isTrue();
        assertThat(ContentDisposition.parse(header).isAttachment()).isTrue();
        assertThat(ContentDisposition.parse(header).getFilename()).isEqualTo(name);
        verify(input).close();
    }

    @ParameterizedTest
    @CsvSource({"../report.pdf, report.pdf", "folder\\report.pdf, report.pdf", "., attachment", "' ', attachment"})
    void legacyMetadataCannotInjectDirectoriesIntoDownloadNames(String raw, String safe) throws Exception {
        when(files.openReady(19L)).thenReturn(new AssetFileContent(
                new ByteArrayInputStream(new byte[] {8}), 1, raw, "application/pdf", AssetType.DOCUMENT));
        var response = new MockHttpServletResponse();
        writer.write(19L, null, new MockHttpServletRequest("GET", PUBLIC_PATH), response);
        assertThat(ContentDisposition.parse(response.getHeader("Content-Disposition")).getFilename()).isEqualTo(safe);
    }

    @Test
    void directHeadChecksMetadataWithoutRedirectingToAGetSignature() throws Exception {
        var direct = new MediaResponseWriter(files, "direct");
        var input = spy(new ByteArrayInputStream(new byte[] {8, 9}));
        when(files.openReady(19L)).thenReturn(new AssetFileContent(input, 2, "image.png", "image/png", AssetType.IMAGE));
        var response = new MockHttpServletResponse();
        direct.write(19L, null, new MockHttpServletRequest("HEAD", PUBLIC_PATH), response);
        assertThat(response.getStatus()).isEqualTo(200);
        assertThat(response.getContentLength()).isEqualTo(2);
        assertThat(response.getHeader("Location")).isNull();
        assertThat(response.getContentAsByteArray()).isEmpty();
        verify(files, org.mockito.Mockito.never()).signedUrl(19L);
        verify(input).close();
    }

    @Test
    void directModeSignsOnlyAfterPublicAuthorization() throws Exception {
        var direct = new MediaResponseWriter(files, "direct");
        var mvc = MockMvcBuilders.standaloneSetup(new PublicMediaController(paths, assets, direct)).build();
        when(assets.isPublic(19L)).thenReturn(false, true);
        mvc.perform(get(PUBLIC_PATH)).andExpect(status().isNotFound());
        org.mockito.Mockito.verifyNoInteractions(files);
        when(files.signedUrl(19L)).thenReturn("https://oss.example.test/object?signature=temporary");
        mvc.perform(get(PUBLIC_PATH)).andExpect(status().isFound())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(header().string("Location", "https://oss.example.test/object?signature=temporary"));
        verify(files, org.mockito.Mockito.never()).openReady(19L);
    }

    @Test
    void missingObjectAndStorageFailureHaveDifferentCacheClassification() throws Exception {
        when(assets.isPublic(19L)).thenReturn(true);
        when(files.openReady(19L))
                .thenThrow(new ApiException(ApiErrorCode.NOT_FOUND, "missing"))
                .thenThrow(new ApiException(ApiErrorCode.INTERNAL_ERROR, "storage failure"));
        var mvc = MockMvcBuilders.standaloneSetup(new PublicMediaController(paths, assets, writer))
                .setControllerAdvice(new dev.amai.portfolio.web.advice.GlobalExceptionHandler())
                .build();
        mvc.perform(get(PUBLIC_PATH)).andExpect(status().isNotFound())
                .andExpect(header().string("Cache-Control", "no-store")).andExpect(content().string(""));
        mvc.perform(get(PUBLIC_PATH)).andExpect(status().isInternalServerError())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(header().doesNotExist("X-Accel-Expires"));
    }

    @ParameterizedTest
    @EnumSource(value = ApiErrorCode.class, names = {"NOT_FOUND", "INTERNAL_ERROR"})
    void privateOpenFailureDoesNotWriteAnEtag(ApiErrorCode failure) throws Exception {
        var privateAssets = mock(AssetService.class);
        when(files.openReady(19L)).thenThrow(new ApiException(failure, "storage failure"));
        Filter tomcatHeaderBehavior = (request, response, chain) ->
                chain.doFilter(request, new HttpServletResponseWrapper((HttpServletResponse) response) {
                    @Override
                    public void setHeader(String name, String value) {
                        if (value != null) {
                            super.setHeader(name, value);
                        }
                    }
                });
        var mvc = MockMvcBuilders.standaloneSetup(new PrivateMediaController(paths, privateAssets, writer))
                .setControllerAdvice(new dev.amai.portfolio.web.advice.GlobalExceptionHandler())
                .addFilters(tomcatHeaderBehavior).build();

        mvc.perform(get("/api/v1/media/private/19").header("If-None-Match", "\"other\""))
                .andExpect(status().is(failure.status().value()))
                .andExpect(header().doesNotExist("ETag"));
        verify(privateAssets).requireReadable(19L);
        verify(files).openReady(19L);
    }

    @ParameterizedTest
    @ValueSource(ints = {15, 17})
    void lengthMismatchBeforeCommitCannotSetPublicCacheHeaders(int actual) throws Exception {
        var input = spy(new ByteArrayInputStream(new byte[actual]));
        when(files.openReady(19L)).thenReturn(new AssetFileContent(input, 16, "asset", "image/png", AssetType.IMAGE));
        var response = new MockHttpServletResponse();
        writer.write(19L, null, new MockHttpServletRequest("GET", PUBLIC_PATH), response);
        assertThat(response.getStatus()).isEqualTo(500);
        assertThat(response.getContentAsByteArray()).isEmpty();
        assertThat(response.getHeader("Cache-Control")).isEqualTo("no-store");
        assertThat(response.getHeader("X-Accel-Expires")).isNull();
        verify(input).close();
    }

    @Test
    void truncatedCommittedResponseAbortsAndClosesStorage() throws Exception {
        byte[] truncated = new byte[8192];
        var input = spy(new ByteArrayInputStream(truncated));
        when(files.openReady(19L)).thenReturn(new AssetFileContent(input, 10000, "asset", "image/png", AssetType.IMAGE));
        var response = new MockHttpServletResponse();
        response.setBufferSize(1024);
        assertThatThrownBy(() -> writer.write(19L, null, new MockHttpServletRequest("GET", PUBLIC_PATH), response))
                .isInstanceOf(IOException.class);
        assertThat(response.isCommitted()).isTrue();
        assertThat(response.getContentAsByteArray()).isEqualTo(truncated);
        assertThat(response.getHeader("Content-Length")).isEqualTo("10000");
        verify(input).close();
    }
}
