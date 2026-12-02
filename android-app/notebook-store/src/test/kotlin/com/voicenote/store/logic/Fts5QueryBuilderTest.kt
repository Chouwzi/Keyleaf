package com.voicenote.store.logic

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class Fts5QueryBuilderTest {

    @Test
    fun blankAndPunctuationOnlyQueriesReturnNull() {
        assertNull(Fts5QueryBuilder.buildMatchQuery(""))
        assertNull(Fts5QueryBuilder.buildMatchQuery("   \t\n "))
        assertNull(Fts5QueryBuilder.buildMatchQuery("---"))
        assertNull(Fts5QueryBuilder.buildMatchQuery("="))
        assertNull(Fts5QueryBuilder.buildMatchQuery("\"\""))
        assertNull(Fts5QueryBuilder.buildMatchQuery("() * ^"))
    }

    @Test
    fun foldsVietnameseDStrokeAndQuotesTerms() {
        assertEquals("\"de\" \"quy\"", Fts5QueryBuilder.buildMatchQuery("de quy"))
        assertEquals("\"dệ\" \"quy\"", Fts5QueryBuilder.buildMatchQuery("đệ quy"))
        assertEquals("\"DẠI\" \"HỌC\"", Fts5QueryBuilder.buildMatchQuery("ĐẠI HỌC"))
    }

    @Test
    fun preservesTechnicalTokencharsAndEscapesFtsOperators() {
        assertEquals("\"O(log\" \"n)\"", Fts5QueryBuilder.buildMatchQuery("O(log n)"))
        assertEquals("\"std::vector<int>\"", Fts5QueryBuilder.buildMatchQuery("std::vector<int>"))
        assertEquals("\"nullptr\"", Fts5QueryBuilder.buildMatchQuery("nullptr"))
        assertEquals("\"C++\"", Fts5QueryBuilder.buildMatchQuery("C++"))
        assertEquals("\"user_locked\"", Fts5QueryBuilder.buildMatchQuery("user_locked"))
        assertEquals("\"foo\"\"bar\"", Fts5QueryBuilder.buildMatchQuery("foo\"bar"))
        assertEquals("\"a\" \"AND\" \"b\" \"OR\" \"NOT\" \"c\"", Fts5QueryBuilder.buildMatchQuery("a AND b OR NOT c"))
    }

    @Test
    fun foldVietnameseDReplacesBothLowerAndUpperStroke() {
        assertEquals("dinh ly DUNG", Fts5QueryBuilder.foldVietnameseD("định lý ĐÚNG".replace('ị', 'i').replace('ý', 'y').replace('Ú', 'U')))
        assertEquals("dD", Fts5QueryBuilder.foldVietnameseD("đĐ"))
    }

    @Test
    fun stripsIsoControlCharactersIncludingNulBeforeQuoting() {
        assertEquals("\"abcdef\"", Fts5QueryBuilder.buildMatchQuery("abc\u0000def"))
        assertEquals("\"abc\" \"def\"", Fts5QueryBuilder.buildMatchQuery("abc\u0007\tdef\u001B"))
        assertNull(Fts5QueryBuilder.buildMatchQuery("\u0000\u0001\u007F"))
    }
}
