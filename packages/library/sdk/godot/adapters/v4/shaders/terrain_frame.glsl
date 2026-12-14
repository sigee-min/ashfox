	UV *= uv_scale;
	vec3 world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	vec3 wn = normalize((MODEL_MATRIX * vec4(NORMAL, 0.0)).xyz);
	vec3 abs_n = abs(wn);
	vec3 voxel_t;
	vec3 voxel_b;
	if (abs_n.y >= abs_n.x && abs_n.y >= abs_n.z) {
		voxel_t = vec3(1.0, 0.0, 0.0);
		voxel_b = vec3(0.0, 0.0, 1.0);
	} else if (abs_n.x >= abs_n.z) {
		voxel_t = vec3(0.0, 0.0, wn.x >= 0.0 ? -1.0 : 1.0);
		voxel_b = vec3(0.0, -1.0, 0.0);
	} else {
		voxel_t = vec3(wn.z >= 0.0 ? 1.0 : -1.0, 0.0, 0.0);
		voxel_b = vec3(0.0, -1.0, 0.0);
	}
	vec3 cam_pos = INV_VIEW_MATRIX[3].xyz;
	vec3 cam_vec = cam_pos - world_pos;
	float dist = length(cam_vec);
	v_cam_dist = dist;
	vec3 wv = cam_vec / max(dist, 0.0001);
	tangent_sun = vec3(dot(sun_dir, voxel_t), dot(sun_dir, voxel_b), dot(sun_dir, wn));
	v_view_t = normalize((VIEW_MATRIX * vec4(voxel_t, 0.0)).xyz);
	v_view_b = normalize((VIEW_MATRIX * vec4(voxel_b, 0.0)).xyz);

	// Intersect adjacent camera rays with the voxel face. On a planar face
	// ray / dot(ray, n) is affine, so only perspective depth varies per pixel.
	vec3 n_view = mat3(VIEW_MATRIX) * wn;
	vec3 ray = PROJECTION_MATRIX[3].w == 0.0 ? mat3(VIEW_MATRIX) * cam_vec : vec3(0.0,0.0,1.0);
	float incidence = dot(ray,n_view);
	vec3 slope = ray / (abs(incidence) > 0.00001 ? incidence : 0.00001);
	vec2 span = 2.0 / (VIEWPORT_SIZE * vec2(PROJECTION_MATRIX[0].x, PROJECTION_MATRIX[1].y));
	vec3 du = v_view_t - n_view * dot(slope,v_view_t);
	vec3 dv = v_view_b - n_view * dot(slope,v_view_b);
	v_uv_footprint = vec4(du.x,dv.x,du.y,dv.y) * span.xxyy;
