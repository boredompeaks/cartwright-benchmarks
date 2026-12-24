# Identical for every engine and every mode.
real_ip_header X-Forwarded-For;
set_real_ip_from ${LOADGEN_CIDR};
gzip on; gzip_comp_level 5; gzip_min_length 1024;
gzip_types application/json application/graphql-response+json text/plain text/css application/javascript;
client_max_body_size 2m;
proxy_http_version 1.1;
proxy_set_header Connection "";
proxy_set_header Host ${UPSTREAM_HOST_HEADER};
proxy_set_header X-Forwarded-For $remote_addr;
proxy_set_header X-Forwarded-Proto http;
proxy_connect_timeout 5s; proxy_send_timeout 30s; proxy_read_timeout 30s;
proxy_buffering on;
