cmake_minimum_required(VERSION 3.22.1)
project(voicenote_opus LANGUAGES C CXX)

set(OPUS_SOURCE_DIR "" CACHE PATH "Optional local path to xiph/opus v1.5.2 source")

set(OPUS_BUILD_SHARED_LIBRARY OFF CACHE BOOL "" FORCE)
set(OPUS_BUILD_TESTING OFF CACHE BOOL "" FORCE)
set(OPUS_BUILD_PROGRAMS OFF CACHE BOOL "" FORCE)
set(OPUS_INSTALL_PKG_CONFIG_MODULE OFF CACHE BOOL "" FORCE)
set(OPUS_INSTALL_CMAKE_CONFIG_MODULE OFF CACHE BOOL "" FORCE)
set(OPUS_CUSTOM_MODES OFF CACHE BOOL "" FORCE)
set(OPUS_FIXED_POINT OFF CACHE BOOL "" FORCE)

set(OPUS_VENDORED_DIR "${CMAKE_CURRENT_SOURCE_DIR}/third_party/opus")
if(OPUS_SOURCE_DIR AND EXISTS "${OPUS_SOURCE_DIR}/CMakeLists.txt")
    add_subdirectory("${OPUS_SOURCE_DIR}" "${CMAKE_CURRENT_BINARY_DIR}/opus-build" EXCLUDE_FROM_ALL)
elseif(EXISTS "${OPUS_VENDORED_DIR}/CMakeLists.txt")
    add_subdirectory("${OPUS_VENDORED_DIR}" "${CMAKE_CURRENT_BINARY_DIR}/opus-build" EXCLUDE_FROM_ALL)
else()
    include(FetchContent)
    FetchContent_Declare(
        opus
        URL https://downloads.xiph.org/releases/opus/opus-1.5.2.tar.gz
        URL_HASH SHA256=65c1d2f78b9f2fb20082c38cbe47c951ad5839345876e46941612ee87f9a7ce1
    )
    FetchContent_MakeAvailable(opus)
endif()

add_library(voicenote_opus SHARED opus_jni.cpp)
target_link_options(voicenote_opus PRIVATE "-Wl,-z,max-page-size=16384")
target_link_libraries(voicenote_opus PRIVATE opus log)
