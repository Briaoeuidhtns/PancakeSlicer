set(_expat_entropy "")
if(EMSCRIPTEN)
  set(_expat_entropy CMAKE_ARGS -DXML_DEV_URANDOM=ON)
endif()
orcaslicer_add_cmake_project(EXPAT
  SOURCE_DIR          ${CMAKE_CURRENT_LIST_DIR}/expat
  ${_expat_entropy}
)

if (MSVC)
    add_debug_dep(dep_EXPAT)
endif ()
