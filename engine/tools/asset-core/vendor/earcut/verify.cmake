# Generated from pinned source.json; unchanged upstream files are verified.
file(SHA256 "${CMAKE_CURRENT_LIST_DIR}/include/mapbox/earcut.hpp" actual)
if(NOT actual STREQUAL "3b838bc3f643d34ced850b6d53b19e2d9abdf6c2c067425b02868d131379b3cc")
  message(FATAL_ERROR "earcut identity mismatch: include/mapbox/earcut.hpp")
endif()
file(SHA256 "${CMAKE_CURRENT_LIST_DIR}/LICENSE" actual)
if(NOT actual STREQUAL "828f2aed51b6526881a236758ec9b08cd69928fbfc70346d9d44a0b3a3444fe1")
  message(FATAL_ERROR "earcut identity mismatch: LICENSE")
endif()
