package dev.amai.portfolio.knowledge.mapper;

import dev.amai.portfolio.knowledge.entity.model.KnowledgeCatalogRow;
import java.util.List;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

/** 读取公开站点内容目录所需的只读投影，不加载正文、草稿或任何后台字段。 */
@Mapper
public interface KnowledgeCatalogMapper {
    /**
     * 读取公开且允许索引的博客正式标题、标签、摘要和路由标识，一篇多标签时返回多行。
     * 结果按标题、文档 ID 和标签名稳定排序，便于上游缓存命中。
     *
     * @param publishedStage 正式正文阶段编码，仅取该槽位的内容
     * @return 按稳定顺序排列的标题与标签行
     */
    List<KnowledgeCatalogRow> blogEntries(@Param("publishedStage") int publishedStage);
}
