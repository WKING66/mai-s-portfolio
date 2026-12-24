package dev.amai.portfolio.asset.convert;

import dev.amai.portfolio.asset.api.AssetMetadataData;
import dev.amai.portfolio.asset.api.AssetResourceData;
import dev.amai.portfolio.asset.api.AssetType;
import dev.amai.portfolio.asset.api.AssetUsage;
import dev.amai.portfolio.asset.entity.domain.MediaAssetDO;
import dev.amai.portfolio.asset.entity.vo.AssetVo;
import dev.amai.portfolio.asset.enums.MediaAssetType;
import org.mapstruct.Mapper;
import org.mapstruct.Mapping;
import org.mapstruct.ReportingPolicy;
import org.mapstruct.factory.Mappers;

/** 资产同名字段转换；就绪校验、授权和路径生成由资产服务负责。 */
@Mapper(unmappedTargetPolicy = ReportingPolicy.ERROR)
public interface AssetConvert {
    AssetConvert MAPPER = Mappers.getMapper(AssetConvert.class);

    AssetVo to(AssetResourceData resource);

    AssetMetadataData to(MediaAssetDO asset);

    AssetResourceData to(MediaAssetDO asset, String resourceUrl);

    /** 存储编码使用资产域既有规则，不依赖枚举 ordinal。 */
    default AssetType to(Integer type) {
        return MediaAssetType.toApiType(type);
    }

    /** 缺失或非法用途继续明确失败，不把损坏元数据投影成空用途。 */
    default AssetUsage toUsage(Integer usage) {
        return AssetUsage.fromCode(usage);
    }
}
