package dev.amai.portfolio.portfolio.service.impl;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;
import dev.amai.portfolio.portfolio.entity.domain.SiteConfigDO;
import dev.amai.portfolio.portfolio.mapper.SiteConfigMapper;
import dev.amai.portfolio.asset.api.*;
import dev.amai.portfolio.system.api.TaxonomyQueryService;
import java.util.*;
import java.time.*;
import org.junit.jupiter.api.Test;

class SiteProfileServiceImplTest {
    @Test void siteReadUsesOneTruthAndSignedResourcesWithExpiryWithoutProxyPaths() {
        var mapper = mock(SiteConfigMapper.class);
        var taxonomy = mock(TaxonomyQueryService.class);
        var assets = mock(AssetQueryService.class);
        var row = new SiteConfigDO();
        row.setId(1L); row.setDisplayName("site author"); row.setAvatarMediaId(19L); row.setResumeMediaId(20L);
        row.setUpdatedAt(LocalDateTime.of(2026, 10, 7, 0, 0));
        when(mapper.selectList(any())).thenReturn(List.of(row));
        when(taxonomy.featuredTechTags()).thenReturn(List.of());
        when(assets.findReady(19L, AssetType.IMAGE, AssetView.PUBLIC)).thenReturn(Optional.of(new AssetResourceData(19L, AssetType.IMAGE,
            AssetUsage.IMAGE, null, "image.png", "image/png", 12L, "/api/v1/media/public/19/11111111111111111111111111111111")));
        when(assets.findReady(20L, AssetType.DOCUMENT, AssetView.PUBLIC)).thenReturn(Optional.of(new AssetResourceData(20L, AssetType.DOCUMENT,
            AssetUsage.ATTACHMENT, null, "resume.pdf", "application/pdf", 12L, "/api/v1/media/public/20/22222222222222222222222222222222")));
        var result = new SiteProfileServiceImpl(mapper, taxonomy, assets, mock(org.springframework.context.ApplicationEventPublisher.class)).profile();
        assertThat(result.displayName()).isEqualTo("site author");
        assertThat(result.avatarUrl()).isEqualTo("/api/v1/media/public/19/11111111111111111111111111111111");
        assertThat(result.resumeUrl()).isEqualTo("/api/v1/media/public/20/22222222222222222222222222222222");
        assertThat(result.updatedAt()).isEqualTo(row.getUpdatedAt());
    }
}
