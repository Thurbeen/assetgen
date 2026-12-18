#!/bin/sh
set -eu
folder="$1"
scale="$2"
cd /opt/quadwild
sed "s/^scaleFact .*/scaleFact $scale/" config/main_config/flow_noalign.txt > /tmp/flow.txt
quadwild "$folder/dense.obj" 2 config/prep_config/basic_setup.txt
quad_from_patches "$folder/dense_rem_p0.obj" 0 /tmp/flow.txt
mv "$folder/dense_rem_p0_0_quadrangulation_smooth.obj" "$folder/quads.obj"
