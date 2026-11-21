#pragma once

#include <algorithm>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <exception>
#include <mutex>
#include <system_error>
#include <vector>

// Single-threaded WebAssembly builds have no std::thread; they always run serially.
#if !(defined(__EMSCRIPTEN__) && !defined(__EMSCRIPTEN_PTHREADS__))
#include <thread>
#define EENGINE_ASSET_PARALLEL 1
#endif

namespace eengine::asset {

/**
 * Runs body(i) for every i in [0, count) on up to `threads` threads.
 *
 * Contract: each index is independent and writes only its own outputs, so the
 * result never depends on the thread count or scheduling. If any call throws,
 * the exception of the lowest failing index is rethrown after all started work
 * has finished, which is the exception a serial loop would have raised.
 */
template <typename Body>
void ParallelFor(std::size_t count, std::uint32_t threads, Body&& body) {
#ifdef EENGINE_ASSET_PARALLEL
    const std::size_t workers = std::min<std::size_t>(threads, count);
    if (workers > 1u) {
        std::atomic<std::size_t> next{0u};
        std::atomic<std::size_t> failedAt{count};
        std::mutex failureMutex;
        std::exception_ptr failure;
        const auto run = [&]() {
            for (;;) {
                const std::size_t index = next.fetch_add(1u, std::memory_order_relaxed);
                // Indices are handed out in increasing order, so every index
                // below a recorded failure has already been started.
                if (index >= count || index > failedAt.load(std::memory_order_relaxed)) return;
                try {
                    body(index);
                } catch (...) {
                    const std::lock_guard lock(failureMutex);
                    if (index < failedAt.load(std::memory_order_relaxed)) {
                        failedAt.store(index, std::memory_order_relaxed);
                        failure = std::current_exception();
                    }
                }
            }
        };
        std::vector<std::thread> pool;
        pool.reserve(workers - 1u);
        try {
            for (std::size_t i = 1u; i < workers; ++i) pool.emplace_back(run);
        } catch (const std::system_error&) {
            // Fewer threads than requested: the remaining work runs below.
        }
        run();
        for (auto& thread : pool) thread.join();
        if (failure) std::rethrow_exception(failure);
        return;
    }
#else
    (void)threads;
#endif
    for (std::size_t index = 0u; index < count; ++index) body(index);
}

}  // namespace eengine::asset
