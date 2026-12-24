package dev.amai.portfolio.blog.mapper;

import static org.assertj.core.api.Assertions.assertThat;

import com.baomidou.mybatisplus.core.MybatisConfiguration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.apache.ibatis.builder.xml.XMLMapperBuilder;
import org.apache.ibatis.mapping.BoundSql;
import org.junit.jupiter.api.Test;

class BlogMetaSqlTest {
    @Test
    void defaultCatalogOnlyProjectsPublicFormalMetadataAndCapsResults() throws Exception {
        assertThat(query(null).getSql().replaceAll("\\s+", " ")).contains(
                        "SELECT b.id, b.slug, c.title, b.published_at FROM blog_post b",
                        "JOIN document_content c ON c.document_id = d.id AND c.stage = ?",
                        "WHERE d.publish_status = 1 AND d.visibility_level = 1",
                        "ORDER BY b.published_at DESC, b.id DESC LIMIT 100")
                .doesNotContain("ai_index_enabled", " IN ", "c.content", "_tag", "c.summary");
    }

    @Test
    void filteredQueryBindsEachSlugAndKeepsTheSameVisibilityFilters() throws Exception {
        BoundSql statement = query(List.of("public-post", "old-post"));
        assertThat(statement.getSql().replaceAll("\\s+", " "))
                .containsPattern("WHERE d.publish_status = 1 AND d.visibility_level = 1 AND b.slug IN \\( \\? , \\? \\)")
                .doesNotContain("public-post", "old-post", "LIMIT");
        assertThat(statement.getParameterMappings()).hasSize(3);
    }

    private BoundSql query(List<String> slugs) throws Exception {
        MybatisConfiguration configuration = new MybatisConfiguration();
        try (var input = getClass().getResourceAsStream("/mapper/BlogPostMapper.xml")) {
            new XMLMapperBuilder(input, configuration, "mapper/BlogPostMapper.xml",
                    configuration.getSqlFragments()).parse();
        }
        Map<String, Object> parameters = new HashMap<>();
        parameters.put("slugs", slugs);
        parameters.put("publishedStage", 1);
        return configuration.getMappedStatement(BlogPostMapper.class.getName() + ".selectPublicMeta")
                .getBoundSql(parameters);
    }
}
