#!/usr/bin/env python3
"""Convert a bounded, previously downloaded OSM XML extract to an offline map."""
import argparse
import json
import xml.etree.ElementTree as ET
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--input', required=True)
parser.add_argument('--output', required=True)
parser.add_argument('--bounds', nargs=4, type=float, metavar=('WEST', 'SOUTH', 'EAST', 'NORTH'), required=True)
args = parser.parse_args()
west, south, east, north = args.bounds
if not -180 <= west < east <= 180 or not -85 <= south < north <= 85:
    parser.error('Invalid map coverage')
root = ET.parse(args.input).getroot()
nodes = {node.attrib['id']: [float(node.attrib['lon']), float(node.attrib['lat'])] for node in root.findall('node')}
features = []
for way in root.findall('way'):
    tags = {tag.attrib['k']: tag.attrib['v'] for tag in way.findall('tag')}
    visible = {key: value for key, value in tags.items() if key in {'highway','building','landuse','natural','waterway','water','leisure','railway','name'}}
    coordinates = [nodes[nd.attrib['ref']] for nd in way.findall('nd') if nd.attrib['ref'] in nodes]
    if not visible or len(coordinates) < 2:
        continue
    polygon = coordinates[0] == coordinates[-1] and len(coordinates) >= 4 and not tags.get('highway') and not tags.get('railway') and (tags.get('waterway') != 'stream')
    features.append({'type':'Feature','id':'way/'+way.attrib['id'],'properties':visible,'geometry':{'type':'Polygon' if polygon else 'LineString','coordinates':[coordinates] if polygon else coordinates}})
for node in root.findall('node'):
    tags = {tag.attrib['k']: tag.attrib['v'] for tag in node.findall('tag')}
    if tags.get('name') and (tags.get('place') or tags.get('amenity') or tags.get('tourism')):
        features.append({'type':'Feature','id':'node/'+node.attrib['id'],'properties':{'name':tags['name']},'geometry':{'type':'Point','coordinates':nodes[node.attrib['id']]}})
result = {'type':'FeatureCollection','bbox':[west,south,east,north], 'coverage':{'west':west,'south':south,'east':east,'north':north}, 'attribution':'© OpenStreetMap contributors','license':'ODbL-1.0','source':f'https://api.openstreetmap.org/api/0.6/map?bbox={west},{south},{east},{north}','features':features}
Path(args.output).parent.mkdir(parents=True, exist_ok=True)
Path(args.output).write_text(json.dumps(result,ensure_ascii=False,separators=(',',':'))+'\n')
print(f'{len(features)} map features, {Path(args.output).stat().st_size} bytes')
