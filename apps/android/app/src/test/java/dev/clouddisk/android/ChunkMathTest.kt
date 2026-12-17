package dev.clouddisk.android

import dev.clouddisk.android.network.ChunkMath
import org.junit.Assert.assertEquals
import org.junit.Test

class ChunkMathTest {
    @Test
    fun calculatesChunksFor25GiB() {
        val size25GiB = 25L * 1024L * 1024L * 1024L
        val chunk256MiB = 256L * 1024L * 1024L
        assertEquals(100, ChunkMath.chunkCount(size25GiB, chunk256MiB))
    }

    @Test
    fun computesRemainderLengthForFinalChunk() {
        assertEquals(200L, ChunkMath.chunkLengthAt(1000L, 400L, 2))
    }

    @Test
    fun sha256MatchesStandardVector() {
        assertEquals(
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            ChunkMath.sha256Hex("abc".toByteArray()),
        )
    }
}
