package dev.amai.portfolio.agent.mapper;

import java.sql.Array;
import java.sql.CallableStatement;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.List;
import org.apache.ibatis.type.BaseTypeHandler;
import org.apache.ibatis.type.JdbcType;

/** 按检索顺序在 PostgreSQL 文本数组与问答来源列表之间转换。 */
public class AgentSourcesTypeHandler extends BaseTypeHandler<List<String>> {
    @Override
    public void setNonNullParameter(PreparedStatement statement, int index, List<String> sources, JdbcType jdbcType)
            throws SQLException {
        Array array = statement.getConnection().createArrayOf("text", sources.toArray(String[]::new));
        try {
            statement.setArray(index, array);
        } finally {
            array.free();
        }
    }

    @Override
    public List<String> getNullableResult(ResultSet result, String columnName) throws SQLException {
        return readSources(result.getArray(columnName));
    }

    @Override
    public List<String> getNullableResult(ResultSet result, int columnIndex) throws SQLException {
        return readSources(result.getArray(columnIndex));
    }

    @Override
    public List<String> getNullableResult(CallableStatement statement, int columnIndex) throws SQLException {
        return readSources(statement.getArray(columnIndex));
    }

    private List<String> readSources(Array array) throws SQLException {
        if (array == null) {
            return null;
        }
        try {
            return List.of((String[]) array.getArray());
        } finally {
            array.free();
        }
    }
}
