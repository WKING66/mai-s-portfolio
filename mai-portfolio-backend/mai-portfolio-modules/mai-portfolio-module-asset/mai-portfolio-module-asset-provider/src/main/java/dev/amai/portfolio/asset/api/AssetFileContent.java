package dev.amai.portfolio.asset.api;

import java.io.IOException;
import java.io.InputStream;

/** 授权读取和导出共用的流及可信元数据。调用方负责关闭流，避免占用存储连接。 */
public record AssetFileContent(
        // 已打开的存储流
        InputStream input,

        // READY 时记录的完整字节长度
        long size,

        // 资产保存的原始文件名
        String filename,

        // 资产保存的 MIME 类型
        String contentType,

        // 区分可内联图片与强制下载的文档、附件
        AssetType type)
        implements AutoCloseable {
    /** 代理响应和 OSS 签名共用下载名称，避免切换模式后出现不同的文件名。 */
    public static String safeFilename(String raw) {
        String name = raw == null ? "" : raw.replace((char) 92, '/');
        name = name.substring(name.lastIndexOf('/') + 1)
                .replaceAll("[\\p{Cntrl}]", "_").strip();
        return name.isEmpty() || name.equals(".") || name.equals("..") ? "attachment" : name;
    }

    @Override
    public void close() throws IOException {
        input.close();
    }
}
