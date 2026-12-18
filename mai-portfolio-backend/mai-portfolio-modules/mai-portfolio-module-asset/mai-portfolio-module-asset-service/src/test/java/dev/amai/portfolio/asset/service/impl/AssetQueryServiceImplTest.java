package dev.amai.portfolio.asset.service.impl;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;
import com.baomidou.mybatisplus.core.MybatisConfiguration;
import com.baomidou.mybatisplus.core.metadata.TableInfoHelper;
import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import dev.amai.portfolio.asset.api.*;
import dev.amai.portfolio.asset.component.MediaPathFactory;
import dev.amai.portfolio.asset.entity.domain.MediaAssetDO;
import dev.amai.portfolio.asset.mapper.MediaAssetMapper;
import java.util.*;
import org.apache.ibatis.builder.MapperBuilderAssistant;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

class AssetQueryServiceImplTest {
    private final MediaAssetMapper mapper = mock(MediaAssetMapper.class);
    private final AssetQueryServiceImpl service =
            new AssetQueryServiceImpl(mapper, new MediaPathFactory("00".repeat(32)));

    @BeforeAll static void metadata() {
        TableInfoHelper.initTableInfo(new MapperBuilderAssistant(new MybatisConfiguration(), "test"), MediaAssetDO.class);
    }

    @Test void bulkQueryUsesReadyTypeAndIdsWithoutRetrievingObjectBytesOrInferringUsageFromKeys() {
        MediaAssetDO row = new MediaAssetDO();
        row.setId(19L); row.setType(0); row.setStatus(1); row.setUsage(AssetUsage.IMAGE.code());
        row.setUploaderAccountId(7L); row.setStorageKey("legacy/arbitrary/object.png");
        row.setOriginalFilename("image.png"); row.setContentType("image/png"); row.setByteSize(12L);
        when(mapper.selectList(any())).thenReturn(List.of(row));
        var found = service.findReady(Set.of(19L, 20L), AssetType.IMAGE, AssetView.PUBLIC);
        assertThat(found.keySet()).containsExactly(19L);
        assertThat(found.get(19L).usage()).isEqualTo(AssetUsage.IMAGE);
        assertThat(found.get(19L).resourceUrl()).matches("/api/v1/media/public/19/[0-9a-f]{32}");
        var query = ArgumentCaptor.forClass(LambdaQueryWrapper.class);
        verify(mapper).selectList(query.capture());
        assertThat(query.getValue().getSqlSegment()).contains(" IN ", "status", "asset_type");
        assertThat(query.getValue().getParamNameValuePairs().values()).contains(19L, 20L, 1, 0);
        verifyNoMoreInteractions(mapper);
    }

    @Test void invalidIdsAndEmptyBatchHaveNoExternalEffects() {
        assertThat(service.findReady((Long) null, AssetType.IMAGE, AssetView.PUBLIC)).isEmpty();
        assertThat(service.findReady(0L, AssetType.IMAGE, AssetView.PUBLIC)).isEmpty();
        assertThat(service.findReady(Set.of(), AssetType.IMAGE, AssetView.PUBLIC)).isEmpty();
        verifyNoInteractions(mapper);
    }
    @Test void metadataQueryDoesNotDependOnStorageAvailability() {
        var row = new MediaAssetDO();
        row.setId(19L); row.setStatus(1); row.setType(0); row.setUsage(AssetUsage.AVATAR.code()); row.setUploaderAccountId(7L);
        when(mapper.selectById(19L)).thenReturn(row);
        assertThat(service.findReadyMetadata(19L)).contains(new AssetMetadataData(19L, AssetType.IMAGE, AssetUsage.AVATAR, 7L));
        row.setStatus(2);
        assertThat(service.findReadyMetadata(19L)).isEmpty();
        verify(mapper, times(2)).selectById(19L);
    }
}
