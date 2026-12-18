package dev.amai.portfolio.storage.oss;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

import com.aliyun.oss.OSS;
import com.aliyun.oss.model.OSSObject;
import com.aliyun.oss.model.ObjectMetadata;
import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.NullAndEmptySource;
import org.junit.jupiter.params.provider.ValueSource;

class AliyunOssDownloadUrlTest {
    @ParameterizedTest
    @ValueSource(strings = {
            "report.pdf", "archive.tar.gz", "document.docx", "table.xlsx", "README",
            "说明 文档+v2.pdf", "report \"final\"; 100% *'.zip"
    })
    void opensLegacyBinAndLeavesItsDownloadNameToTheMediaLayer(String filename) throws Exception {
        OSS client = mock(OSS.class);
        String logicalKey = "assets/attachments/legacy.bin";
        byte[] expected = filename.getBytes(StandardCharsets.UTF_8);
        var remote = new OSSObject();
        var metadata = new ObjectMetadata();
        metadata.setContentLength(expected.length);
        remote.setObjectMetadata(metadata);
        remote.setObjectContent(new ByteArrayInputStream(expected));
        when(client.getObject("test-bucket", "fixture/" + logicalKey)).thenReturn(remote);

        var storage = new AliyunOssObjectStorage(client, "test-bucket", "fixture");
        try (var content = storage.open(logicalKey)) {
            assertThat(content.byteSize()).isEqualTo(expected.length);
            assertThat(content.inputStream().readAllBytes()).isEqualTo(expected);
        }
        verify(client).getObject("test-bucket", "fixture/" + logicalKey);
        verifyNoMoreInteractions(client);
    }

    @ParameterizedTest
    @NullAndEmptySource
    @ValueSource(strings = {" ", "../report.pdf", "folder\\report.pdf", "bad\r\nX-Header: injected.pdf", "bad\u0000.pdf"})
    void rejectsInvalidKeysBeforeCallingOss(String key) {
        OSS client = mock(OSS.class);
        var storage = new AliyunOssObjectStorage(client, "test-bucket");

        assertThatThrownBy(() -> storage.open(key)).isInstanceOf(IllegalArgumentException.class);
        verifyNoInteractions(client);
    }
}
